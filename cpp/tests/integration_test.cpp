// Integration test against tools/mock-supabase.mjs.
// Run through:  node tools/run-cpp-test.mjs <path-to-test-exe>
// (it starts the mock and passes its URL as argv[1]).

#include <commdriver/commdriver.hpp>

#include <chrono>
#include <iostream>
#include <string>
#include <thread>

using commdriver::Client;
using commdriver::Error;
using commdriver::ErrorCode;
using commdriver::json;
using commdriver::Route;

static int failures = 0;
static int checks = 0;

#define CHECK(condition)                                                                    \
    do {                                                                                    \
        ++checks;                                                                           \
        if (!(condition)) {                                                                 \
            ++failures;                                                                     \
            std::cerr << "FAIL " << __FILE__ << ":" << __LINE__ << "  " #condition << "\n"; \
        }                                                                                   \
    } while (0)

template <typename Fn>
static bool throwsCode(ErrorCode expected, Fn&& fn) {
    try {
        fn();
    } catch (const Error& e) {
        if (e.code() != expected) std::cerr << "  got " << e.codeName() << ": " << e.what() << "\n";
        return e.code() == expected;
    }
    return false;
}

static void sleepMs(int ms) { std::this_thread::sleep_for(std::chrono::milliseconds(ms)); }

int main(int argc, char** argv) {
    if (argc < 3) {
        std::cerr << "usage: integration_test <mock-url> <routes.json>\n";
        return 2;
    }
    const std::string url = argv[1];
    const std::string anonKey = "mock-anon-key";

    try {
        Client comm(url, anonKey);
        comm.loadRoutesFile(argv[2]);

        // ---- tables ----
        json all = comm.get("products");
        CHECK(all.is_array() && all.size() == 4);
        CHECK(all[0]["name"] == "Cable & Adapter, 2m");
        json software = comm.get("products", {{"category", "software"}});
        CHECK(software.size() == 1 && software[0]["name"] == "Editor Pro");
        CHECK(comm.get("product", {{"id", 2}})["name"] == "Mouse");
        CHECK(comm.get("product", {{"id", 999}}).is_null());
        CHECK(comm.get("document", {{"slug", "welcome"}})["title"] == "Hello");

        // Route built in code; value needs URL encoding.
        comm.addRoute("byName", Route::table("products").filter("name", "eq.{name}"));
        json byName = comm.get("byName", {{"name", "Cable & Adapter, 2m"}});
        CHECK(byName.size() == 1 && byName[0]["id"] == 4);

        comm.addRoute("priced", Route::table("products").filter("price", "gte.{min}").filter("price", "lte.{max}"));
        CHECK(comm.get("priced", {{"min", 20}, {"max", 60}}).size() == 2);

        // ---- storage ----
        CHECK(comm.get("appConfig")["theme"] == "dark");
        CHECK(throwsCode(ErrorCode::NotAuthenticated, [&] { comm.get("userSettings"); }));

        int sessionChanges = 0;
        comm.onSessionChange([&](const commdriver::Session&) { ++sessionChanges; });
        commdriver::Session session = comm.signIn("test@example.com", "password123");
        CHECK(session.userId == "user-123");
        CHECK(sessionChanges == 1);
        CHECK(comm.get("userSettings")["language"] == "en");
        CHECK(comm.get("userSave", {{"slot", "slot2"}})["level"] == 9);
        CHECK(throwsCode(ErrorCode::NotFound, [&] { comm.get("userSettings", {{"userId", "other-user"}}); }));
        CHECK(throwsCode(ErrorCode::InvalidParam, [&] { comm.get("userSave", {{"slot", "../../other-user/settings"}}); }));
        json files = comm.list("userSaves");
        CHECK(files.size() == 2 && files[0]["name"] == "slot1.json");

        // Restoring a saved session reads the user id from the token.
        Client restored(url, anonKey);
        restored.addRoute("userSettings", Route::userJson("user-data", "{userId}/settings.json"));
        commdriver::Session saved;
        saved.accessToken = session.accessToken;
        restored.setSession(saved);
        CHECK(restored.userId() == "user-123");
        CHECK(restored.get("userSettings")["volume"] == 0.8);

        // ---- rpc ----
        CHECK(comm.get("addNumbers", {{"a", 2}, {"b", 3}})["sum"] == 5);
        CHECK(comm.get("addNumbers", {{"a", 2}, {"b", 3}, {"tags", json::array({"x", "y"})}})["tags"].size() == 2);

        // ---- errors ----
        CHECK(throwsCode(ErrorCode::RouteNotFound, [&] { comm.get("nope"); }));
        CHECK(throwsCode(ErrorCode::MissingParam, [&] { comm.get("product"); }));
        CHECK(throwsCode(ErrorCode::InvalidRoute, [&] { comm.addRoute("bad", json{{"type", "table"}}); }));
        CHECK(throwsCode(ErrorCode::AuthFailed, [&] { Client(url, anonKey).signIn("test@example.com", "wrong"); }));
        comm.addRoute("missingTable", Route::table("does_not_exist"));
        CHECK(throwsCode(ErrorCode::NotFound, [&] { comm.get("missingTable"); }));
        {
            Client wrongKey(url, "wrong");
            wrongKey.addRoute("products", Route::table("products"));
            CHECK(throwsCode(ErrorCode::HttpError, [&] { wrongKey.get("products"); }));
            commdriver::Result result = wrongKey.tryGet("products");
            CHECK(!result.ok && result.status == 401);
        }
        {
            Client dead("http://127.0.0.1:1", anonKey);
            dead.addRoute("products", Route::table("products"));
            CHECK(throwsCode(ErrorCode::NetworkError, [&] { dead.get("products"); }));
        }
        {
            commdriver::CancelToken cancelled;
            cancelled.cancel();
            CHECK(throwsCode(ErrorCode::Aborted, [&] { comm.get("products", json::object(), &cancelled); }));
        }

        // ---- heartbeat ----
        auto mockState = [&]() -> json {
            // /__test/state is served for any method and ignores auth.
            commdriver::HttpRequest req;
            req.method = "GET";
            req.url = url + "/__test/state";
            return json::parse(commdriver::detail::defaultTransport()(req, nullptr).body);
        };
        auto mockPost = [&](const std::string& path, const json& body) {
            commdriver::HttpRequest req;
            req.method = "POST";
            req.url = url + path;
            req.body = body.dump();
            commdriver::detail::defaultTransport()(req, nullptr);
        };

        std::mutex m;
        std::vector<json> received;
        std::vector<std::string> errors;
        auto& hb = comm.heartbeat();
        hb.setInterval(std::chrono::milliseconds(40));
        hb.setPresence({"device-1", {{"version", "1.0"}}});
        hb.onError([&](const Error& e) {
            std::lock_guard<std::mutex> lock(m);
            errors.push_back(e.what());
        });
        hb.watch("commands", {{"deviceId", "device-1"}}, [&](const json& rows) {
            std::lock_guard<std::mutex> lock(m);
            received.push_back(rows);
        });
        hb.start();
        CHECK(hb.running());
        hb.start();  // second start is a no-op

        sleepMs(300);
        {
            std::lock_guard<std::mutex> lock(m);
            CHECK(received.size() == 1);  // unchanged data is delivered once
        }
        json state = mockState();
        CHECK(state["heartbeats"]["device-1"]["status"] == "online");
        CHECK(state["heartbeats"]["device-1"]["payload"]["version"] == "1.0");
        CHECK(state["heartbeatLog"].size() >= 3);

        mockPost("/__test/commands", {{"id", 2}, {"device_id", "device-1"}, {"action", "shutdown"}});
        sleepMs(300);
        {
            std::lock_guard<std::mutex> lock(m);
            CHECK(received.size() == 2);
            CHECK(received.size() == 2 && received[1][1]["action"] == "shutdown");
        }

        hb.stop();
        CHECK(!hb.running());
        state = mockState();
        CHECK(state["heartbeats"]["device-1"]["status"] == "offline");
        const size_t requestsAtStop = state["requests"].size();
        sleepMs(300);
        CHECK(mockState()["requests"].size() == requestsAtStop);  // silent after stop()
        hb.stop();  // repeated stop is fine
        {
            std::lock_guard<std::mutex> lock(m);
            for (const auto& e : errors) std::cerr << "  heartbeat error: " << e << "\n";
            CHECK(errors.empty());
        }

        // Restart in deferred mode; stop() from inside a callback must not deadlock.
        hb.setDeferCallbacks(true);
        hb.start();
        sleepMs(200);
        {
            std::lock_guard<std::mutex> lock(m);
            CHECK(received.size() == 2);  // queued, not yet delivered
        }
        CHECK(hb.dispatchPending() == 1);
        {
            std::lock_guard<std::mutex> lock(m);
            CHECK(received.size() == 3);
        }
        hb.setDeferCallbacks(false);
        std::atomic<int> selfStopped{0};
        hb.watch("products", json::object(), [&](const json&) {
            ++selfStopped;
            hb.stop();
        });
        sleepMs(300);
        CHECK(selfStopped.load() == 1);
        CHECK(!hb.running());
        hb.stop();

        // Errors are reported and the loop keeps going.
        std::atomic<int> errorCount{0};
        Client flaky(url, anonKey);
        flaky.heartbeat().setInterval(std::chrono::milliseconds(30)).onError([&](const Error& e) {
            if (e.code() == ErrorCode::RouteNotFound) ++errorCount;
        });
        flaky.heartbeat().watch("nope", json::object(), [](const json&) {});
        flaky.heartbeat().start();
        sleepMs(200);
        // No explicit stop(): the Client destructor must stop the thread cleanly.
        CHECK(errorCount.load() >= 2);

        // stop() aborts a request that is in flight instead of waiting for it.
        {
            std::atomic<int> slowErrors{0};
            Client slow(url, anonKey);
            slow.addRoute("slow", Route::table("slow"));
            slow.heartbeat().onError([&](const Error&) { ++slowErrors; });
            slow.heartbeat().watch("slow", json::object(), [](const json&) {});
            slow.heartbeat().start();
            sleepMs(200);
            const auto begin = std::chrono::steady_clock::now();
            slow.heartbeat().stop();
            const auto took = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now() - begin).count();
            if (took >= 1000) std::cerr << "  stop() took " << took << " ms" << std::endl;
            CHECK(took < 1000);
            CHECK(slowErrors.load() == 0);  // the aborted request is not reported as an error
        }

        // A request that outlives the timeout fails with Timeout.
        {
            commdriver::Config config;
            config.url = url;
            config.anonKey = anonKey;
            config.timeoutMs = 300;
            Client impatient(config);
            impatient.addRoute("slow", Route::table("slow"));
            const auto begin = std::chrono::steady_clock::now();
            CHECK(throwsCode(ErrorCode::Timeout, [&] { impatient.get("slow"); }));
            const auto took = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now() - begin).count();
            if (took >= 1000) std::cerr << "  timeout took " << took << " ms" << std::endl;
            CHECK(took < 1000);
        }

        comm.signOut();
        CHECK(!comm.session().signedIn());
    } catch (const std::exception& e) {
        std::cerr << "UNEXPECTED EXCEPTION: " << e.what() << "\n";
        return 1;
    }

    std::cout << (checks - failures) << "/" << checks << " checks passed\n";
    return failures == 0 ? 0 : 1;
}
