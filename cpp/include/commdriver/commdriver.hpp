// CommunicationDriver - C++ client (header-only, C++17)
//
// Route-based access to Supabase (database rows, JSON files in Storage, per-user
// JSON files) plus a background heartbeat with an explicit stop().
//
// Dependencies:
//   * nlohmann/json  (bundled in cpp/third_party)
//   * HTTP backend   Windows: WinHTTP (built in, nothing to install)
//                    elsewhere, or with COMMDRIVER_USE_CURL defined: libcurl
//                    or define COMMDRIVER_NO_DEFAULT_TRANSPORT and set Config::transport.
//
// See docs/cpp.md and docs/heartbeat.md.

#ifndef COMMDRIVER_COMMDRIVER_HPP
#define COMMDRIVER_COMMDRIVER_HPP

#include <atomic>
#include <cctype>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <fstream>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

#if !defined(COMMDRIVER_NO_DEFAULT_TRANSPORT)
#  if defined(_WIN32) && !defined(COMMDRIVER_USE_CURL)
#    define COMMDRIVER_USE_WINHTTP 1
#    ifndef WIN32_LEAN_AND_MEAN
#      define WIN32_LEAN_AND_MEAN
#    endif
#    ifndef NOMINMAX
#      define NOMINMAX
#    endif
#    include <windows.h>
#    include <winhttp.h>
#    if defined(_MSC_VER)
#      pragma comment(lib, "winhttp.lib")
#    endif
#  else
#    ifndef COMMDRIVER_USE_CURL
#      define COMMDRIVER_USE_CURL 1
#    endif
#    include <curl/curl.h>
#  endif
#endif

namespace commdriver {

using json = nlohmann::json;
/// Parameters for a route: a JSON object such as {{"id", 5}, {"slot", "a"}}.
using Params = nlohmann::json;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

enum class ErrorCode {
    InvalidConfig,
    InvalidRoute,
    RouteNotFound,
    MissingParam,
    InvalidParam,
    NotAuthenticated,
    AuthFailed,
    NotFound,
    HttpError,
    NetworkError,
    Timeout,
    Aborted,
    InvalidJson,
};

inline const char* toString(ErrorCode code) {
    switch (code) {
        case ErrorCode::InvalidConfig: return "INVALID_CONFIG";
        case ErrorCode::InvalidRoute: return "INVALID_ROUTE";
        case ErrorCode::RouteNotFound: return "ROUTE_NOT_FOUND";
        case ErrorCode::MissingParam: return "MISSING_PARAM";
        case ErrorCode::InvalidParam: return "INVALID_PARAM";
        case ErrorCode::NotAuthenticated: return "NOT_AUTHENTICATED";
        case ErrorCode::AuthFailed: return "AUTH_FAILED";
        case ErrorCode::NotFound: return "NOT_FOUND";
        case ErrorCode::HttpError: return "HTTP_ERROR";
        case ErrorCode::NetworkError: return "NETWORK_ERROR";
        case ErrorCode::Timeout: return "TIMEOUT";
        case ErrorCode::Aborted: return "ABORTED";
        case ErrorCode::InvalidJson: return "INVALID_JSON";
    }
    return "UNKNOWN";
}

/// Every failure in the driver is reported as this exception.
class Error : public std::runtime_error {
public:
    Error(ErrorCode code, const std::string& message, long status = 0, std::string body = {})
        : std::runtime_error(message), code_(code), status_(status), body_(std::move(body)) {}

    ErrorCode code() const noexcept { return code_; }
    const char* codeName() const noexcept { return toString(code_); }
    /// HTTP status, or 0 when the error did not come from a response.
    long status() const noexcept { return status_; }
    /// Raw response body, when there was one.
    const std::string& body() const noexcept { return body_; }

private:
    ErrorCode code_;
    long status_;
    std::string body_;
};

// ---------------------------------------------------------------------------
// HTTP transport
// ---------------------------------------------------------------------------

/// Lets another thread abort a request that is in flight.
class CancelToken {
public:
    void cancel() {
        cancelled_.store(true);
        std::lock_guard<std::mutex> lock(mutex_);
        if (abort_) abort_();
    }
    void reset() { cancelled_.store(false); }
    bool cancelled() const noexcept { return cancelled_.load(); }

    /// Used by transports: `fn` is called (once, from the cancelling thread) on cancel().
    void setAbort(std::function<void()> fn) {
        std::lock_guard<std::mutex> lock(mutex_);
        abort_ = std::move(fn);
    }
    void clearAbort() {
        std::lock_guard<std::mutex> lock(mutex_);
        abort_ = nullptr;
    }

private:
    std::atomic<bool> cancelled_{false};
    std::mutex mutex_;
    std::function<void()> abort_;
};

struct HttpRequest {
    std::string method;
    std::string url;
    std::vector<std::pair<std::string, std::string>> headers;
    std::string body;
    long timeoutMs = 15000;
};

struct HttpResponse {
    long status = 0;
    std::string body;
};

/// Performs one HTTP request. Throws Error(NetworkError / Timeout / Aborted) on failure.
/// `cancel` may be null.
using Transport = std::function<HttpResponse(const HttpRequest&, CancelToken* cancel)>;

namespace detail {

#if defined(COMMDRIVER_USE_WINHTTP)

inline std::wstring widen(const std::string& s) {
    if (s.empty()) return {};
    int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    std::wstring w(static_cast<size_t>(n), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), &w[0], n);
    return w;
}

struct WinHttpHandle {
    HINTERNET h = nullptr;
    std::mutex mutex;
    WinHttpHandle() = default;
    WinHttpHandle(const WinHttpHandle&) = delete;
    WinHttpHandle& operator=(const WinHttpHandle&) = delete;
    ~WinHttpHandle() { close(); }
    void close() {
        std::lock_guard<std::mutex> lock(mutex);
        if (h) {
            WinHttpCloseHandle(h);
            h = nullptr;
        }
    }
};

/// WinHTTP's own timeouts are coarse (a 300 ms limit can take seconds to fire),
/// so one background thread enforces each request's deadline by closing its handle.
class WinHttpWatchdog {
public:
    using Clock = std::chrono::steady_clock;

    WinHttpWatchdog() = default;
    WinHttpWatchdog(const WinHttpWatchdog&) = delete;
    WinHttpWatchdog& operator=(const WinHttpWatchdog&) = delete;
    ~WinHttpWatchdog() {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            quit_ = true;
        }
        cv_.notify_all();
        if (thread_.joinable()) thread_.join();
    }

    std::uint64_t add(Clock::time_point deadline, std::shared_ptr<WinHttpHandle> handle,
                      std::shared_ptr<std::atomic<bool>> timedOut) {
        std::lock_guard<std::mutex> lock(mutex_);
        if (!thread_.joinable()) thread_ = std::thread([this] { run(); });
        const std::uint64_t id = nextId_++;
        entries_[id] = Entry{deadline, std::move(handle), std::move(timedOut)};
        cv_.notify_all();
        return id;
    }

    void remove(std::uint64_t id) {
        std::lock_guard<std::mutex> lock(mutex_);
        entries_.erase(id);
    }

private:
    struct Entry {
        Clock::time_point deadline;
        std::shared_ptr<WinHttpHandle> handle;
        std::shared_ptr<std::atomic<bool>> timedOut;
    };

    void run() {
        std::unique_lock<std::mutex> lock(mutex_);
        while (!quit_) {
            if (entries_.empty()) {
                cv_.wait(lock);
                continue;
            }
            const auto now = Clock::now();
            auto next = Clock::time_point::max();
            for (auto it = entries_.begin(); it != entries_.end();) {
                if (it->second.deadline <= now) {
                    it->second.timedOut->store(true);
                    it->second.handle->close();
                    it = entries_.erase(it);
                } else {
                    if (it->second.deadline < next) next = it->second.deadline;
                    ++it;
                }
            }
            if (next != Clock::time_point::max()) cv_.wait_until(lock, next);
        }
    }

    std::mutex mutex_;
    std::condition_variable cv_;
    std::map<std::uint64_t, Entry> entries_;
    std::uint64_t nextId_ = 1;
    bool quit_ = false;
    std::thread thread_;
};

struct WinHttpState {
    WinHttpHandle session;
    WinHttpWatchdog watchdog;
};

inline HttpResponse winHttpSend(const std::shared_ptr<WinHttpState>& state, const HttpRequest& req,
                                CancelToken* cancel) {
    auto timedOut = std::make_shared<std::atomic<bool>>(false);
    auto fail = [&](const char* step) -> Error {
        DWORD code = GetLastError();
        if (cancel && cancel->cancelled()) return Error(ErrorCode::Aborted, "Request was aborted");
        if (timedOut->load() || code == ERROR_WINHTTP_TIMEOUT) {
            return Error(ErrorCode::Timeout, "Request timed out: " + req.url);
        }
        return Error(ErrorCode::NetworkError,
                     std::string("Network error (") + step + ", WinHTTP code " + std::to_string(code) + "): " + req.url);
    };

    std::wstring url = widen(req.url);
    URL_COMPONENTS parts{};
    parts.dwStructSize = sizeof(parts);
    parts.dwSchemeLength = static_cast<DWORD>(-1);
    parts.dwHostNameLength = static_cast<DWORD>(-1);
    parts.dwUrlPathLength = static_cast<DWORD>(-1);
    parts.dwExtraInfoLength = static_cast<DWORD>(-1);
    if (!WinHttpCrackUrl(url.c_str(), static_cast<DWORD>(url.size()), 0, &parts)) {
        throw Error(ErrorCode::InvalidConfig, "Invalid URL: " + req.url);
    }
    std::wstring host(parts.lpszHostName, parts.dwHostNameLength);
    std::wstring path(parts.lpszUrlPath, parts.dwUrlPathLength);
    if (parts.lpszExtraInfo) path.append(parts.lpszExtraInfo, parts.dwExtraInfoLength);
    if (path.empty()) path = L"/";
    const bool secure = parts.nScheme == INTERNET_SCHEME_HTTPS;

    WinHttpHandle connection;
    connection.h = WinHttpConnect(state->session.h, host.c_str(), parts.nPort, 0);
    if (!connection.h) throw fail("connect");

    // The request handle is shared with the cancel token: closing it from
    // another thread is how WinHTTP aborts a synchronous call.
    auto request = std::make_shared<WinHttpHandle>();
    request->h = WinHttpOpenRequest(connection.h, widen(req.method).c_str(), path.c_str(), nullptr,
                                    WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES,
                                    secure ? WINHTTP_FLAG_SECURE : 0);
    if (!request->h) throw fail("open request");
    const HINTERNET h = request->h;

    struct AbortScope {
        CancelToken* token;
        ~AbortScope() {
            if (token) token->clearAbort();
        }
    } abortScope{cancel};
    if (cancel) {
        cancel->setAbort([request] { request->close(); });
        if (cancel->cancelled()) throw Error(ErrorCode::Aborted, "Request was aborted");
    }

    // The timeout is a deadline for the whole request, enforced by the watchdog.
    const int timeout = static_cast<int>(req.timeoutMs > 0 ? req.timeoutMs : 15000);
    WinHttpSetTimeouts(h, timeout, timeout, timeout, timeout);
    struct WatchScope {
        WinHttpWatchdog& watchdog;
        std::uint64_t id;
        ~WatchScope() { watchdog.remove(id); }
    } watchScope{state->watchdog, state->watchdog.add(WinHttpWatchdog::Clock::now() + std::chrono::milliseconds(timeout),
                                                      request, timedOut)};
#if defined(WINHTTP_OPTION_DECOMPRESSION)
    DWORD decompression = WINHTTP_DECOMPRESSION_FLAG_ALL;
    WinHttpSetOption(h, WINHTTP_OPTION_DECOMPRESSION, &decompression, sizeof(decompression));
#endif

    std::string headerText;
    for (const auto& header : req.headers) headerText += header.first + ": " + header.second + "\r\n";
    if (!headerText.empty()) {
        std::wstring wide = widen(headerText);
        if (!WinHttpAddRequestHeaders(h, wide.c_str(), static_cast<DWORD>(wide.size()), WINHTTP_ADDREQ_FLAG_ADD)) {
            throw fail("headers");
        }
    }

    const DWORD bodySize = static_cast<DWORD>(req.body.size());
    if (!WinHttpSendRequest(h, WINHTTP_NO_ADDITIONAL_HEADERS, 0,
                            bodySize ? static_cast<LPVOID>(const_cast<char*>(req.body.data())) : nullptr, bodySize,
                            bodySize, 0)) {
        throw fail("send");
    }
    if (!WinHttpReceiveResponse(h, nullptr)) throw fail("receive");

    HttpResponse response;
    DWORD status = 0;
    DWORD statusSize = sizeof(status);
    if (!WinHttpQueryHeaders(h, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX,
                             &status, &statusSize, WINHTTP_NO_HEADER_INDEX)) {
        throw fail("status");
    }
    response.status = static_cast<long>(status);

    char buffer[8192];
    for (;;) {
        DWORD read = 0;
        if (!WinHttpReadData(h, buffer, sizeof(buffer), &read)) throw fail("read");
        if (read == 0) break;
        response.body.append(buffer, read);
    }
    return response;
}

inline Transport defaultTransport() {
    auto state = std::make_shared<WinHttpState>();
    WinHttpHandle* session = &state->session;
    const wchar_t* agent = L"CommunicationDriver/1.0";
    session->h = WinHttpOpen(agent, 4 /* WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY */, WINHTTP_NO_PROXY_NAME,
                             WINHTTP_NO_PROXY_BYPASS, 0);
    if (!session->h) {
        session->h = WinHttpOpen(agent, WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_NO_PROXY_NAME,
                                 WINHTTP_NO_PROXY_BYPASS, 0);
    }
    if (!session->h) throw Error(ErrorCode::NetworkError, "Could not initialise WinHTTP");
    return [state](const HttpRequest& req, CancelToken* cancel) { return winHttpSend(state, req, cancel); };
}

#elif defined(COMMDRIVER_USE_CURL)

inline size_t curlWrite(char* data, size_t size, size_t count, void* user) {
    static_cast<std::string*>(user)->append(data, size * count);
    return size * count;
}

inline int curlProgress(void* user, curl_off_t, curl_off_t, curl_off_t, curl_off_t) {
    auto* cancel = static_cast<CancelToken*>(user);
    return cancel && cancel->cancelled() ? 1 : 0;
}

inline HttpResponse curlSend(const HttpRequest& req, CancelToken* cancel) {
    static std::once_flag once;
    std::call_once(once, [] { curl_global_init(CURL_GLOBAL_DEFAULT); });

    if (cancel && cancel->cancelled()) throw Error(ErrorCode::Aborted, "Request was aborted");
    CURL* curl = curl_easy_init();
    if (!curl) throw Error(ErrorCode::NetworkError, "Could not initialise libcurl");

    HttpResponse response;
    curl_slist* headers = nullptr;
    for (const auto& header : req.headers) {
        headers = curl_slist_append(headers, (header.first + ": " + header.second).c_str());
    }
    char errorBuffer[CURL_ERROR_SIZE] = {0};
    curl_easy_setopt(curl, CURLOPT_URL, req.url.c_str());
    curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, req.method.c_str());
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, curlWrite);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, &response.body);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, req.timeoutMs > 0 ? req.timeoutMs : 15000L);
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_ACCEPT_ENCODING, "");
    curl_easy_setopt(curl, CURLOPT_ERRORBUFFER, errorBuffer);
    curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 0L);
    curl_easy_setopt(curl, CURLOPT_XFERINFOFUNCTION, curlProgress);
    curl_easy_setopt(curl, CURLOPT_XFERINFODATA, cancel);
    if (!req.body.empty() || req.method == "POST") {
        curl_easy_setopt(curl, CURLOPT_POSTFIELDS, req.body.c_str());
        curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE_LARGE, static_cast<curl_off_t>(req.body.size()));
    }

    const CURLcode result = curl_easy_perform(curl);
    if (result == CURLE_OK) curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &response.status);
    curl_slist_free_all(headers);
    curl_easy_cleanup(curl);

    if (result == CURLE_ABORTED_BY_CALLBACK) throw Error(ErrorCode::Aborted, "Request was aborted");
    if (result == CURLE_OPERATION_TIMEDOUT) throw Error(ErrorCode::Timeout, "Request timed out: " + req.url);
    if (result != CURLE_OK) {
        const std::string reason = errorBuffer[0] ? errorBuffer : curl_easy_strerror(result);
        throw Error(ErrorCode::NetworkError, "Network error (" + reason + "): " + req.url);
    }
    return response;
}

inline Transport defaultTransport() { return &curlSend; }

#else

inline Transport defaultTransport() {
    throw Error(ErrorCode::InvalidConfig,
                "COMMDRIVER_NO_DEFAULT_TRANSPORT is defined: set Config::transport to your own HTTP function");
}

#endif

// ---- small helpers ---------------------------------------------------------

inline std::string urlEncode(const std::string& value) {
    static const char* hex = "0123456789ABCDEF";
    std::string out;
    out.reserve(value.size());
    for (unsigned char c : value) {
        if (std::isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~') {
            out += static_cast<char>(c);
        } else {
            out += '%';
            out += hex[c >> 4];
            out += hex[c & 15];
        }
    }
    return out;
}

inline std::string base64UrlDecode(const std::string& input) {
    std::string out;
    unsigned int buffer = 0;
    int bits = 0;
    for (char ch : input) {
        int value;
        if (ch >= 'A' && ch <= 'Z') value = ch - 'A';
        else if (ch >= 'a' && ch <= 'z') value = ch - 'a' + 26;
        else if (ch >= '0' && ch <= '9') value = ch - '0' + 52;
        else if (ch == '-' || ch == '+') value = 62;
        else if (ch == '_' || ch == '/') value = 63;
        else continue;
        buffer = (buffer << 6) | static_cast<unsigned int>(value);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out += static_cast<char>((buffer >> bits) & 0xFF);
        }
    }
    return out;
}

/// Claims of a JWT, or null when the token is not a JWT.
inline json jwtClaims(const std::string& token) {
    const size_t first = token.find('.');
    if (first == std::string::npos) return nullptr;
    const size_t second = token.find('.', first + 1);
    if (second == std::string::npos) return nullptr;
    json claims = json::parse(base64UrlDecode(token.substr(first + 1, second - first - 1)), nullptr, false);
    return claims.is_object() ? claims : json(nullptr);
}

inline long long nowSeconds() {
    return std::chrono::duration_cast<std::chrono::seconds>(std::chrono::system_clock::now().time_since_epoch())
        .count();
}

inline std::string paramToString(const json& value, const std::string& key, const std::string& route) {
    if (value.is_string()) return value.get<std::string>();
    if (value.is_boolean()) return value.get<bool>() ? "true" : "false";
    if (value.is_number()) return value.dump();
    throw Error(ErrorCode::InvalidParam,
                "Param \"" + key + "\" for route \"" + route + "\" must be a string, number or boolean");
}

/// A `{name}` / `{name?}` placeholder starting at `pos`, if there is one.
inline bool parsePlaceholder(const std::string& text, size_t pos, std::string& name, bool& optional, size_t& end) {
    if (pos >= text.size() || text[pos] != '{') return false;
    size_t i = pos + 1;
    while (i < text.size() && (std::isalnum(static_cast<unsigned char>(text[i])) || text[i] == '_')) ++i;
    if (i == pos + 1) return false;
    name = text.substr(pos + 1, i - pos - 1);
    optional = i < text.size() && text[i] == '?';
    if (optional) ++i;
    if (i >= text.size() || text[i] != '}') return false;
    end = i + 1;
    return true;
}

inline bool hasParam(const json& params, const std::string& key) {
    auto it = params.find(key);
    return it != params.end() && !it->is_null();
}

/// Replaces placeholders. Returns false when an optional placeholder had no value ("drop this piece").
inline bool substitute(const std::string& text, const json& params, const std::string& route, std::string& out) {
    out.clear();
    bool kept = true;
    for (size_t i = 0; i < text.size();) {
        std::string name;
        bool optional = false;
        size_t end = 0;
        if (parsePlaceholder(text, i, name, optional, end)) {
            if (hasParam(params, name)) {
                out += paramToString(params[name], name, route);
            } else if (optional) {
                kept = false;
            } else {
                throw Error(ErrorCode::MissingParam, "Route \"" + route + "\" needs the param \"" + name + "\"");
            }
            i = end;
        } else {
            out += text[i++];
        }
    }
    return kept;
}

inline std::vector<std::string> storageSegments(const std::string& pathTemplate, const json& params,
                                                const std::string& route) {
    std::string raw;
    if (!substitute(pathTemplate, params, route, raw)) {
        throw Error(ErrorCode::InvalidRoute,
                    "Route \"" + route + "\": optional placeholders are not allowed in storage paths");
    }
    std::vector<std::string> segments;
    size_t start = 0;
    while (start <= raw.size()) {
        size_t slash = raw.find('/', start);
        if (slash == std::string::npos) slash = raw.size();
        std::string segment = raw.substr(start, slash - start);
        if (!segment.empty()) {
            if (segment == "." || segment == ".." || segment.find('\\') != std::string::npos) {
                throw Error(ErrorCode::InvalidParam, "Route \"" + route + "\" resolved to an unsafe path");
            }
            segments.push_back(std::move(segment));
        }
        start = slash + 1;
    }
    return segments;
}

inline std::string joinSegments(const std::vector<std::string>& segments, bool encode) {
    std::string out;
    for (size_t i = 0; i < segments.size(); ++i) {
        if (i) out += '/';
        out += encode ? urlEncode(segments[i]) : segments[i];
    }
    return out;
}

inline void validateRoute(const std::string& name, const json& def) {
    auto requireString = [&](const char* field, bool allowEmpty = false) {
        if (!def.contains(field) || !def[field].is_string() ||
            (!allowEmpty && def[field].get_ref<const std::string&>().empty())) {
            throw Error(ErrorCode::InvalidRoute, "Route \"" + name + "\" needs a string \"" + field + "\"");
        }
    };
    if (name.empty()) throw Error(ErrorCode::InvalidRoute, "Route name must not be empty");
    if (!def.is_object()) throw Error(ErrorCode::InvalidRoute, "Route \"" + name + "\" must be an object");
    const std::string type = def.value("type", std::string());
    if (type == "table") {
        requireString("table");
    } else if (type == "rpc") {
        requireString("function");
    } else if (type == "json" || type == "userJson") {
        requireString("bucket");
        requireString("path", true);
    } else {
        throw Error(ErrorCode::InvalidRoute, "Route \"" + name + "\" has unknown type \"" + type +
                                                 "\" (expected one of: table, json, userJson, rpc)");
    }
}

struct Resolved {
    std::string method = "GET";
    std::string path;
    std::vector<std::pair<std::string, std::string>> headers;
    bool hasBody = false;
    json body;
    bool single = false;
    std::string pick;
};

inline json withUser(const json& def, const Params& params, const std::string& userId, const std::string& route) {
    json merged = params.is_object() ? params : json::object();
    if (!hasParam(merged, "userId")) {
        if (!userId.empty()) merged["userId"] = userId;
        else merged.erase("userId");
    }
    if (def.value("type", std::string()) == "userJson" && !merged.contains("userId")) {
        throw Error(ErrorCode::NotAuthenticated,
                    "Route \"" + route + "\" reads a user file: sign in first or pass a \"userId\" param");
    }
    return merged;
}

inline std::string scalarText(const json& value) {
    return value.is_string() ? value.get<std::string>() : value.dump();
}

inline Resolved resolveRoute(const std::string& name, const json& def, const Params& params,
                             const std::string& userId) {
    const json p = withUser(def, params, userId, name);
    const std::string type = def.value("type", std::string());
    Resolved r;

    if (type == "table") {
        std::string query;
        auto add = [&](const std::string& key, const std::string& value) {
            query += (query.empty() ? "?" : "&") + urlEncode(key) + "=" + urlEncode(value);
        };
        std::string text;
        add("select", def.value("select", std::string("*")));
        if (def.contains("filters") && def["filters"].is_object()) {
            for (auto it = def["filters"].begin(); it != def["filters"].end(); ++it) {
                const json items = it.value().is_array() ? it.value() : json::array({it.value()});
                for (const auto& item : items) {
                    if (item.is_string()) {
                        if (substitute(item.get<std::string>(), p, name, text)) add(it.key(), text);
                    } else {
                        add(it.key(), "eq." + item.dump());
                    }
                }
            }
        }
        if (def.contains("order") && substitute(scalarText(def["order"]), p, name, text)) add("order", text);
        r.single = def.value("single", false);
        if (r.single) {
            add("limit", "1");
        } else if (def.contains("limit") && substitute(scalarText(def["limit"]), p, name, text)) {
            add("limit", text);
        }
        if (def.contains("offset") && substitute(scalarText(def["offset"]), p, name, text)) add("offset", text);
        r.path = "/rest/v1/" + urlEncode(def["table"].get<std::string>()) + query;
        if (def.contains("schema")) r.headers.emplace_back("Accept-Profile", def["schema"].get<std::string>());
        r.pick = def.value("pick", std::string());
        return r;
    }

    if (type == "rpc") {
        r.method = "POST";
        r.hasBody = true;
        r.body = json::object();
        if (def.contains("args") && def["args"].is_object()) {
            for (auto it = def["args"].begin(); it != def["args"].end(); ++it) {
                if (!it.value().is_string()) {
                    r.body[it.key()] = it.value();
                    continue;
                }
                const std::string text = it.value().get<std::string>();
                std::string key;
                bool optional = false;
                size_t end = 0;
                if (parsePlaceholder(text, 0, key, optional, end) && end == text.size()) {
                    // "{name}" on its own keeps the param's JSON type.
                    if (hasParam(p, key)) r.body[it.key()] = p[key];
                    else if (!optional)
                        throw Error(ErrorCode::MissingParam, "Route \"" + name + "\" needs the param \"" + key + "\"");
                } else {
                    std::string out;
                    if (substitute(text, p, name, out)) r.body[it.key()] = out;
                }
            }
        }
        r.path = "/rest/v1/rpc/" + urlEncode(def["function"].get<std::string>());
        if (def.contains("schema")) r.headers.emplace_back("Content-Profile", def["schema"].get<std::string>());
        return r;
    }

    const auto segments = storageSegments(def["path"].get<std::string>(), p, name);
    if (segments.empty()) throw Error(ErrorCode::InvalidRoute, "Route \"" + name + "\" has an empty path");
    const bool isPublic = type == "json" && def.value("public", false);
    r.path = std::string("/storage/v1/object/") + (isPublic ? "public/" : "") +
             urlEncode(def["bucket"].get<std::string>()) + "/" + joinSegments(segments, true);
    return r;
}

inline Resolved resolveList(const std::string& name, const json& def, const Params& params,
                            const std::string& userId, int limit, int offset) {
    const std::string type = def.value("type", std::string());
    if (type != "json" && type != "userJson") {
        throw Error(ErrorCode::InvalidRoute, "Route \"" + name + "\" is not a storage route, so it cannot be listed");
    }
    const json p = withUser(def, params, userId, name);
    Resolved r;
    r.method = "POST";
    r.hasBody = true;
    r.path = "/storage/v1/object/list/" + urlEncode(def["bucket"].get<std::string>());
    r.body = {{"prefix", joinSegments(storageSegments(def["path"].get<std::string>(), p, name), false)},
              {"limit", limit},
              {"offset", offset},
              {"sortBy", {{"column", "name"}, {"order", "asc"}}}};
    return r;
}

}  // namespace detail

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/// Fluent builder for a route definition. Produces the same JSON as routes.json.
class Route {
public:
    /// Rows from a database table or view.
    static Route table(const std::string& table) { return Route({{"type", "table"}, {"table", table}}); }
    /// A JSON file in a storage bucket.
    static Route jsonFile(const std::string& bucket, const std::string& path) {
        return Route({{"type", "json"}, {"bucket", bucket}, {"path", path}});
    }
    /// A JSON file of the signed-in user; `{userId}` in the path is filled in automatically.
    static Route userJson(const std::string& bucket, const std::string& path) {
        return Route({{"type", "userJson"}, {"bucket", bucket}, {"path", path}});
    }
    /// A Postgres function.
    static Route rpc(const std::string& function) { return Route({{"type", "rpc"}, {"function", function}}); }

    Route& select(const std::string& columns) { return set("select", columns); }
    /// PostgREST filter, e.g. filter("id", "eq.{id}"). Call again for more filters.
    Route& filter(const std::string& column, const std::string& expression) {
        json& slot = def_["filters"][column];
        if (slot.is_null()) slot = expression;
        else if (slot.is_array()) slot.push_back(expression);
        else slot = json::array({slot, expression});
        return *this;
    }
    Route& order(const std::string& order) { return set("order", order); }
    Route& limit(int limit) { return set("limit", limit); }
    Route& offset(int offset) { return set("offset", offset); }
    /// Return the first row (or null) instead of an array.
    Route& single(bool value = true) { return set("single", value); }
    /// Return only this column's value.
    Route& pick(const std::string& column) { return set("pick", column); }
    Route& schema(const std::string& schema) { return set("schema", schema); }
    /// For jsonFile routes in a public bucket.
    Route& isPublic(bool value = true) { return set("public", value); }
    /// For rpc routes: a function argument. "{name}" is replaced by the param.
    Route& arg(const std::string& name, const json& value) {
        def_["args"][name] = value;
        return *this;
    }

    const json& definition() const { return def_; }

private:
    explicit Route(json def) : def_(std::move(def)) {}
    Route& set(const char* key, const json& value) {
        def_[key] = value;
        return *this;
    }
    json def_;
};

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

struct Config {
    /// Supabase project URL, e.g. "https://abcd1234.supabase.co".
    std::string url;
    /// The project's anon / publishable key. Never ship the service_role key.
    std::string anonKey;
    /// Per-request timeout in milliseconds.
    long timeoutMs = 15000;
    /// Optional custom HTTP function. Defaults to WinHTTP on Windows, libcurl elsewhere.
    Transport transport;
};

struct Session {
    std::string accessToken;
    std::string refreshToken;
    std::string userId;
    /// Unix time (seconds) at which the access token expires; 0 = unknown.
    long long expiresAt = 0;

    bool signedIn() const { return !accessToken.empty(); }
};

/// Result of the non-throwing tryGet().
struct Result {
    bool ok = false;
    json data;
    ErrorCode code = ErrorCode::NetworkError;
    std::string message;
    long status = 0;
};

class Heartbeat;

class Client {
public:
    explicit Client(Config config) : config_(std::move(config)) {
        if (config_.url.rfind("http://", 0) != 0 && config_.url.rfind("https://", 0) != 0) {
            throw Error(ErrorCode::InvalidConfig, "Config::url must be your Supabase project URL");
        }
        if (config_.anonKey.empty()) throw Error(ErrorCode::InvalidConfig, "Config::anonKey is required");
        while (!config_.url.empty() && config_.url.back() == '/') config_.url.pop_back();
        transport_ = config_.transport ? config_.transport : detail::defaultTransport();
    }
    Client(const std::string& url, const std::string& anonKey) : Client(makeConfig(url, anonKey)) {}
    Client(const Client&) = delete;
    Client& operator=(const Client&) = delete;
    inline ~Client();

    // ---- routes ----

    /// Registers (or replaces) a route from its JSON definition.
    Client& addRoute(const std::string& name, const json& definition) {
        detail::validateRoute(name, definition);
        std::lock_guard<std::mutex> lock(mutex_);
        routes_[name] = definition;
        return *this;
    }
    Client& addRoute(const std::string& name, const Route& route) { return addRoute(name, route.definition()); }

    /// Registers many routes. Accepts `{"routes": {...}}` (routes.json) or the bare map.
    Client& addRoutes(const json& routes) {
        const json* map = &routes;
        if (routes.is_object() && routes.contains("routes") && routes["routes"].is_object() &&
            !routes.contains("type")) {
            map = &routes["routes"];
        }
        if (!map->is_object()) throw Error(ErrorCode::InvalidRoute, "Routes must be an object of name -> definition");
        for (auto it = map->begin(); it != map->end(); ++it) addRoute(it.key(), it.value());
        return *this;
    }

    /// Loads routes from a JSON file shared with the JavaScript side.
    Client& loadRoutesFile(const std::string& path) {
        std::ifstream file(path, std::ios::binary);
        if (!file) throw Error(ErrorCode::InvalidRoute, "Could not open routes file: " + path);
        json parsed = json::parse(file, nullptr, false);
        if (parsed.is_discarded()) throw Error(ErrorCode::InvalidJson, "Routes file is not valid JSON: " + path);
        return addRoutes(parsed);
    }

    bool hasRoute(const std::string& name) const {
        std::lock_guard<std::mutex> lock(mutex_);
        return routes_.count(name) != 0;
    }
    bool removeRoute(const std::string& name) {
        std::lock_guard<std::mutex> lock(mutex_);
        return routes_.erase(name) != 0;
    }

    // ---- fetching ----

    /// Fetches a route and returns the parsed JSON. Throws commdriver::Error.
    json get(const std::string& route, const Params& params = json::object(), CancelToken* cancel = nullptr) {
        const detail::Resolved r = detail::resolveRoute(route, routeOrThrow(route), params, userId());
        json data = send(r, cancel);
        if (r.single && data.is_array()) data = data.empty() ? json(nullptr) : json(data[0]);
        if (!r.pick.empty()) {
            auto pick = [&](const json& row) { return row.is_object() && row.contains(r.pick) ? row[r.pick] : json(nullptr); };
            if (data.is_array()) {
                json picked = json::array();
                for (const auto& row : data) picked.push_back(pick(row));
                data = std::move(picked);
            } else {
                data = pick(data);
            }
        }
        return data;
    }

    /// Like get(), but reports failure in the Result instead of throwing.
    Result tryGet(const std::string& route, const Params& params = json::object(),
                  CancelToken* cancel = nullptr) noexcept {
        Result result;
        try {
            result.data = get(route, params, cancel);
            result.ok = true;
        } catch (const Error& e) {
            result.code = e.code();
            result.message = e.what();
            result.status = e.status();
        } catch (const std::exception& e) {
            result.message = e.what();
        }
        return result;
    }

    /// Lists the files in the folder a storage route points at.
    json list(const std::string& route, const Params& params = json::object(), int limit = 100, int offset = 0,
              CancelToken* cancel = nullptr) {
        return send(detail::resolveList(route, routeOrThrow(route), params, userId(), limit, offset), cancel);
    }

    /// Inserts a row, or updates it when the `onConflict` column(s) already match.
    void upsertRow(const std::string& table, const json& row, const std::string& onConflict = {},
                   CancelToken* cancel = nullptr, long timeoutMs = 0) {
        std::string path = "/rest/v1/" + detail::urlEncode(table);
        if (!onConflict.empty()) path += "?on_conflict=" + detail::urlEncode(onConflict);
        request("POST", path, &row, {{"Prefer", "resolution=merge-duplicates,return=minimal"}}, bearer(), cancel,
                timeoutMs);
    }

    // ---- auth ----

    /// Signs in with email + password. The session is kept and refreshed automatically.
    Session signIn(const std::string& email, const std::string& password) {
        return applyAuthResponse(
            authRequest("/auth/v1/token?grant_type=password", {{"email", email}, {"password", password}}));
    }

    /// Exchanges the refresh token for a new access token. Called automatically when needed.
    Session refreshSession() {
        std::lock_guard<std::mutex> refreshLock(refreshMutex_);
        return refreshLocked();
    }

    /// Signs out on the server (best effort) and forgets the session.
    void signOut() {
        const Session current = session();
        if (current.signedIn()) {
            try {
                request("POST", "/auth/v1/logout", nullptr, {}, current.accessToken, nullptr, 5000);
            } catch (const Error&) {
                // The local session is dropped regardless.
            }
        }
        setSession(Session{});
    }

    /// Installs a saved session. Pass a default-constructed Session to clear it.
    void setSession(Session session) {
        if (session.signedIn() && (session.userId.empty() || session.expiresAt == 0)) {
            const json claims = detail::jwtClaims(session.accessToken);
            if (claims.is_object()) {
                if (session.userId.empty() && claims.contains("sub") && claims["sub"].is_string()) {
                    session.userId = claims["sub"].get<std::string>();
                }
                if (session.expiresAt == 0 && claims.contains("exp") && claims["exp"].is_number()) {
                    session.expiresAt = claims["exp"].get<long long>();
                }
            }
        }
        std::function<void(const Session&)> listener;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            session_ = session;
            listener = sessionListener_;
        }
        if (listener) listener(session);
    }

    Session session() const {
        std::lock_guard<std::mutex> lock(mutex_);
        return session_;
    }

    /// Id of the signed-in user, or empty.
    std::string userId() const {
        std::lock_guard<std::mutex> lock(mutex_);
        return session_.userId;
    }

    /// Called whenever the session changes (sign in, refresh, sign out). Persist it here.
    void onSessionChange(std::function<void(const Session&)> listener) {
        std::lock_guard<std::mutex> lock(mutex_);
        sessionListener_ = std::move(listener);
    }

    // ---- heartbeat ----

    /// The heartbeat bound to this client. Configure it, then call start().
    inline Heartbeat& heartbeat();

private:
    static Config makeConfig(const std::string& url, const std::string& anonKey) {
        Config config;
        config.url = url;
        config.anonKey = anonKey;
        return config;
    }

    json routeOrThrow(const std::string& name) const {
        std::lock_guard<std::mutex> lock(mutex_);
        auto it = routes_.find(name);
        if (it == routes_.end()) {
            throw Error(ErrorCode::RouteNotFound, "No route named \"" + name + "\" is registered");
        }
        return it->second;
    }

    json send(const detail::Resolved& r, CancelToken* cancel) {
        return request(r.method, r.path, r.hasBody ? &r.body : nullptr, r.headers, bearer(), cancel, 0);
    }

    /// The token to authenticate with: the (refreshed) session token, or the anon key.
    std::string bearer() {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            if (!session_.signedIn()) return config_.anonKey;
            if (!expiringSoon(session_)) return session_.accessToken;
        }
        std::lock_guard<std::mutex> refreshLock(refreshMutex_);
        {
            // Another thread may have refreshed while we waited.
            std::lock_guard<std::mutex> lock(mutex_);
            if (!session_.signedIn()) return config_.anonKey;
            if (!expiringSoon(session_)) return session_.accessToken;
        }
        return refreshLocked().accessToken;
    }

    static bool expiringSoon(const Session& s) {
        return !s.refreshToken.empty() && s.expiresAt != 0 && detail::nowSeconds() >= s.expiresAt - 60;
    }

    Session refreshLocked() {
        const std::string refreshToken = session().refreshToken;
        if (refreshToken.empty()) throw Error(ErrorCode::NotAuthenticated, "No refresh token: sign in first");
        return applyAuthResponse(
            authRequest("/auth/v1/token?grant_type=refresh_token", {{"refresh_token", refreshToken}}));
    }

    json authRequest(const std::string& path, const json& body) {
        try {
            return request("POST", path, &body, {}, config_.anonKey, nullptr, 0);
        } catch (const Error& e) {
            if (e.code() == ErrorCode::HttpError || e.code() == ErrorCode::NotFound) {
                throw Error(ErrorCode::AuthFailed, e.what(), e.status(), e.body());
            }
            throw;
        }
    }

    Session applyAuthResponse(const json& body) {
        if (!body.is_object() || !body.contains("access_token") || !body["access_token"].is_string()) {
            throw Error(ErrorCode::AuthFailed, "Supabase did not return an access token");
        }
        Session s;
        s.accessToken = body["access_token"].get<std::string>();
        if (body.contains("refresh_token") && body["refresh_token"].is_string()) {
            s.refreshToken = body["refresh_token"].get<std::string>();
        }
        if (body.contains("expires_at") && body["expires_at"].is_number()) {
            s.expiresAt = body["expires_at"].get<long long>();
        } else if (body.contains("expires_in") && body["expires_in"].is_number()) {
            s.expiresAt = detail::nowSeconds() + body["expires_in"].get<long long>();
        }
        if (body.contains("user") && body["user"].is_object() && body["user"].contains("id") &&
            body["user"]["id"].is_string()) {
            s.userId = body["user"]["id"].get<std::string>();
        }
        setSession(s);
        return session();
    }

    json request(const std::string& method, const std::string& path, const json* body,
                 const std::vector<std::pair<std::string, std::string>>& headers, const std::string& token,
                 CancelToken* cancel, long timeoutMs) {
        HttpRequest req;
        req.method = method;
        req.url = config_.url + path;
        req.timeoutMs = timeoutMs > 0 ? timeoutMs : config_.timeoutMs;
        req.headers.emplace_back("apikey", config_.anonKey);
        req.headers.emplace_back("Authorization", "Bearer " + token);
        if (body) {
            req.headers.emplace_back("Content-Type", "application/json");
            req.body = body->dump();
        }
        for (const auto& header : headers) req.headers.push_back(header);

        if (cancel && cancel->cancelled()) throw Error(ErrorCode::Aborted, "Request was aborted");
        const HttpResponse res = transport_(req, cancel);

        json parsed = res.body.empty() ? json(nullptr) : json::parse(res.body, nullptr, false);
        if (res.status < 200 || res.status >= 300) {
            std::string message = "Request failed with HTTP " + std::to_string(res.status);
            bool notFound = res.status == 404;
            if (parsed.is_object()) {
                for (const char* key : {"message", "error_description", "msg", "error"}) {
                    if (parsed.contains(key) && parsed[key].is_string() && !parsed[key].get<std::string>().empty()) {
                        message = parsed[key].get<std::string>();
                        break;
                    }
                }
                // Storage reports a missing (or forbidden) object as HTTP 400 with statusCode "404".
                if (parsed.contains("statusCode")) {
                    const json& inner = parsed["statusCode"];
                    notFound = notFound || (inner.is_string() && inner.get<std::string>() == "404") ||
                               (inner.is_number() && inner.get<long>() == 404);
                }
            }
            throw Error(notFound ? ErrorCode::NotFound : ErrorCode::HttpError, message, notFound ? 404 : res.status,
                        res.body);
        }
        if (parsed.is_discarded()) {
            throw Error(ErrorCode::InvalidJson, "The response was not valid JSON", res.status, res.body);
        }
        return parsed;
    }

    Config config_;
    Transport transport_;
    mutable std::mutex mutex_;
    std::mutex refreshMutex_;
    std::mutex heartbeatMutex_;
    std::map<std::string, json> routes_;
    Session session_;
    std::function<void(const Session&)> sessionListener_;
    std::unique_ptr<Heartbeat> heartbeat_;
};

// ---------------------------------------------------------------------------
// Heartbeat
// ---------------------------------------------------------------------------

/// Tells the backend this client is alive: one row per client, upserted every tick.
struct Presence {
    /// Unique id for this running program / device.
    std::string clientId;
    /// Extra data stored with each ping.
    json payload = json::object();
    std::string table = "client_heartbeats";
    std::string onConflict = "client_id";
};

/// Background thread that pings Supabase and re-fetches watched routes.
/// Nothing is sent before start() or after stop() returns.
class Heartbeat {
public:
    using DataCallback = std::function<void(const json& data)>;
    using ErrorCallback = std::function<void(const Error& error)>;

    explicit Heartbeat(Client& client) : client_(client) {}
    Heartbeat(const Heartbeat&) = delete;
    Heartbeat& operator=(const Heartbeat&) = delete;
    ~Heartbeat() { stop(); }

    /// Time between ticks (default 5 s). Takes effect from the next wait.
    Heartbeat& setInterval(std::chrono::milliseconds interval) {
        std::lock_guard<std::mutex> lock(mutex_);
        interval_ = interval;
        return *this;
    }

    /// Enables the presence ping.
    Heartbeat& setPresence(Presence presence) {
        std::lock_guard<std::mutex> lock(mutex_);
        presence_ = std::move(presence);
        hasPresence_ = true;
        return *this;
    }

    /// Replaces the payload sent with each ping; safe while running.
    Heartbeat& setPayload(json payload) {
        std::lock_guard<std::mutex> lock(mutex_);
        presence_.payload = std::move(payload);
        return *this;
    }

    /// Whether stop() sends one final "offline" ping (default true).
    Heartbeat& setAnnounceStop(bool announce) {
        std::lock_guard<std::mutex> lock(mutex_);
        announceStop_ = announce;
        return *this;
    }

    /// When true, callbacks are queued instead of run on the heartbeat thread;
    /// call dispatchPending() from your own thread (e.g. once per frame) to run them.
    Heartbeat& setDeferCallbacks(bool defer) {
        std::lock_guard<std::mutex> lock(mutex_);
        defer_ = defer;
        return *this;
    }

    /// Called for every failed ping or fetch. The heartbeat keeps running.
    Heartbeat& onError(ErrorCallback callback) {
        std::lock_guard<std::mutex> lock(mutex_);
        onError_ = std::move(callback);
        return *this;
    }

    /// Re-fetches `route` every tick and passes the data to `callback`.
    /// With onlyOnChange (default) the callback only runs when the data differs
    /// from the previous tick. Returns an id for unwatch().
    int watch(const std::string& route, const Params& params, DataCallback callback, bool onlyOnChange = true) {
        auto w = std::make_shared<Watch>();
        w->route = route;
        w->params = params;
        w->callback = std::move(callback);
        w->onlyOnChange = onlyOnChange;
        std::lock_guard<std::mutex> lock(mutex_);
        w->id = nextId_++;
        watches_.push_back(w);
        return w->id;
    }

    void unwatch(int id) {
        std::lock_guard<std::mutex> lock(mutex_);
        for (auto it = watches_.begin(); it != watches_.end(); ++it) {
            if ((*it)->id == id) {
                (*it)->active.store(false);
                watches_.erase(it);
                return;
            }
        }
    }

    /// Starts the background thread; the first tick runs immediately. No-op when running.
    void start() {
        std::lock_guard<std::mutex> lifecycle(lifecycleMutex_);
        if (running_.load()) return;
        if (thread_.joinable()) thread_.join();
        stopRequested_.store(false);
        cancel_.reset();
        {
            // A fresh run delivers the current data again.
            std::lock_guard<std::mutex> lock(mutex_);
            for (auto& w : watches_) w->hasLast = false;
        }
        running_.store(true);
        thread_ = std::thread([this] { run(); });
    }

    /// Stops the heartbeat: aborts any request in flight, sends the final
    /// "offline" ping (if presence is on), and waits for the thread to end.
    /// After it returns nothing more is sent. Safe to call repeatedly, and
    /// from inside a callback (there it returns at once and the thread
    /// finishes right after the callback).
    void stop() {
        if (std::this_thread::get_id() == threadId_.load()) {
            requestStop();
            return;
        }
        std::lock_guard<std::mutex> lifecycle(lifecycleMutex_);
        requestStop();
        if (thread_.joinable()) thread_.join();
    }

    bool running() const noexcept { return running_.load(); }

    /// Runs callbacks queued by setDeferCallbacks(true). Returns how many ran.
    std::size_t dispatchPending() {
        std::deque<std::function<void()>> batch;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            batch.swap(pending_);
        }
        for (auto& fn : batch) fn();
        return batch.size();
    }

private:
    struct Watch {
        int id = 0;
        std::string route;
        json params;
        DataCallback callback;
        bool onlyOnChange = true;
        bool hasLast = false;
        std::string last;
        std::atomic<bool> active{true};
    };

    void requestStop() {
        stopRequested_.store(true);
        cancel_.cancel();
        std::lock_guard<std::mutex> lock(mutex_);
        cv_.notify_all();
    }

    void run() {
        threadId_.store(std::this_thread::get_id());
        while (!stopRequested_.load()) {
            tick();
            std::unique_lock<std::mutex> lock(mutex_);
            cv_.wait_for(lock, interval_, [this] { return stopRequested_.load(); });
        }

        bool announce;
        Presence presence;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            announce = hasPresence_ && announceStop_;
            presence = presence_;
        }
        if (announce) {
            guarded([&] { ping(presence, "offline", nullptr, 3000); });
        }
        threadId_.store(std::thread::id());
        running_.store(false);
    }

    void tick() {
        bool hasPresence;
        Presence presence;
        std::vector<std::shared_ptr<Watch>> watches;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            hasPresence = hasPresence_;
            presence = presence_;
            watches = watches_;
        }

        if (hasPresence && !stopRequested_.load()) {
            guarded([&] { ping(presence, "online", &cancel_, 0); });
        }
        for (const auto& w : watches) {
            if (stopRequested_.load()) return;
            guarded([&] {
                json data = client_.get(w->route, w->params, &cancel_);
                if (stopRequested_.load() || !w->active.load()) return;
                std::string serialized = data.dump();
                if (w->onlyOnChange && w->hasLast && serialized == w->last) return;
                w->last = std::move(serialized);
                w->hasLast = true;
                deliver([w, data] {
                    if (w->active.load()) w->callback(data);
                });
            });
        }
    }

    void ping(const Presence& presence, const char* status, CancelToken* cancel, long timeoutMs) {
        client_.upsertRow(presence.table,
                          {{"client_id", presence.clientId}, {"status", status}, {"payload", presence.payload}},
                          presence.onConflict, cancel, timeoutMs);
    }

    /// Runs `fn`, routing any failure to the error callback so the thread never dies.
    template <typename Fn>
    void guarded(Fn&& fn) {
        try {
            fn();
        } catch (const Error& e) {
            // Requests cancelled by stop() are expected, not failures.
            if (e.code() == ErrorCode::Aborted && stopRequested_.load()) return;
            report(e);
        } catch (const std::exception& e) {
            report(Error(ErrorCode::NetworkError, e.what()));
        } catch (...) {
            report(Error(ErrorCode::NetworkError, "Unknown error in heartbeat"));
        }
    }

    void report(const Error& error) {
        ErrorCallback callback;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            callback = onError_;
        }
        if (callback) deliver([callback, error] { callback(error); });
    }

    void deliver(std::function<void()> fn) {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            if (defer_) {
                pending_.push_back(std::move(fn));
                return;
            }
        }
        try {
            fn();
        } catch (...) {
            // A throwing callback must not take the heartbeat thread down.
        }
    }

    Client& client_;
    std::mutex mutex_;
    std::mutex lifecycleMutex_;
    std::condition_variable cv_;
    std::thread thread_;
    std::atomic<std::thread::id> threadId_{std::thread::id()};
    std::atomic<bool> running_{false};
    std::atomic<bool> stopRequested_{false};
    CancelToken cancel_;

    std::chrono::milliseconds interval_{5000};
    bool hasPresence_ = false;
    Presence presence_;
    bool announceStop_ = true;
    bool defer_ = false;
    ErrorCallback onError_;
    std::vector<std::shared_ptr<Watch>> watches_;
    int nextId_ = 1;
    std::deque<std::function<void()>> pending_;
};

inline Client::~Client() {
    // Stop the background thread before the client it uses goes away.
    heartbeat_.reset();
}

inline Heartbeat& Client::heartbeat() {
    std::lock_guard<std::mutex> lock(heartbeatMutex_);
    if (!heartbeat_) heartbeat_ = std::make_unique<Heartbeat>(*this);
    return *heartbeat_;
}

}  // namespace commdriver

#endif  // COMMDRIVER_COMMDRIVER_HPP
