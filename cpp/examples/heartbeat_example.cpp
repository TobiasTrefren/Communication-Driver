// A long-running program that receives data while it runs, then stops cleanly.
//
// Try it against the mock server (no Supabase project needed):
//   node tools/mock-supabase.mjs 54321
//   heartbeat_example http://127.0.0.1:54321 mock-anon-key routes.example.json
//
// While it runs, add a command and watch it arrive within one interval:
//   curl -X POST http://127.0.0.1:54321/__test/commands -d "{\"id\":2,\"device_id\":\"device-1\",\"action\":\"shutdown\"}"

#include <commdriver/commdriver.hpp>

#include <atomic>
#include <chrono>
#include <iostream>
#include <thread>

int main(int argc, char** argv) {
    if (argc < 4) {
        std::cerr << "usage: heartbeat_example <supabase-url> <anon-key> <routes.json>\n";
        return 2;
    }

    try {
        commdriver::Client comm(argv[1], argv[2]);
        comm.loadRoutesFile(argv[3]);

        // One-off fetches.
        std::cout << "config:   " << comm.get("appConfig").dump() << "\n";
        std::cout << "products: " << comm.get("products", {{"category", "hardware"}}).size() << " hardware items\n";

        // Receive data while running.
        std::atomic<bool> shutdownRequested{false};
        auto& heartbeat = comm.heartbeat();
        heartbeat.setInterval(std::chrono::seconds(2));
        heartbeat.setPresence({"device-1", {{"version", "1.0.0"}}});
        heartbeat.onError([](const commdriver::Error& e) {
            std::cerr << "heartbeat error [" << e.codeName() << "] " << e.what() << "\n";
        });
        heartbeat.watch("commands", {{"deviceId", "device-1"}}, [&](const commdriver::json& commands) {
            // Runs on the heartbeat thread, only when the data changed.
            std::cout << "commands: " << commands.dump() << "\n";
            for (const auto& command : commands) {
                if (command.value("action", "") == "shutdown") shutdownRequested = true;
            }
        });
        heartbeat.start();

        std::cout << "running (waits for a \"shutdown\" command, or 60 s)...\n";
        for (int i = 0; i < 600 && !shutdownRequested; ++i) {
            std::this_thread::sleep_for(std::chrono::milliseconds(100));  // your program's real work goes here
        }

        heartbeat.stop();  // marks the client offline; nothing is sent after this returns
        std::cout << "stopped\n";
    } catch (const commdriver::Error& e) {
        std::cerr << "error [" << e.codeName() << "] " << e.what() << "\n";
        return 1;
    }
    return 0;
}
