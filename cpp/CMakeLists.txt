cmake_minimum_required(VERSION 3.15)
project(CommunicationDriver VERSION 1.0.0 LANGUAGES CXX)

option(COMMDRIVER_USE_CURL "Use libcurl instead of WinHTTP on Windows" OFF)
option(COMMDRIVER_BUILD_EXAMPLES "Build the example program" ON)
option(COMMDRIVER_BUILD_TESTS "Build the integration test" ON)

# Header-only library: link `commdriver::commdriver` and include <commdriver/commdriver.hpp>.
add_library(commdriver INTERFACE)
add_library(commdriver::commdriver ALIAS commdriver)
target_include_directories(commdriver INTERFACE ${CMAKE_CURRENT_SOURCE_DIR}/include)
target_compile_features(commdriver INTERFACE cxx_std_17)

# JSON: use an installed nlohmann_json when there is one, otherwise the bundled copy.
find_package(nlohmann_json QUIET)
if(nlohmann_json_FOUND)
  target_link_libraries(commdriver INTERFACE nlohmann_json::nlohmann_json)
else()
  target_include_directories(commdriver INTERFACE ${CMAKE_CURRENT_SOURCE_DIR}/third_party)
endif()

# HTTP backend.
if(WIN32 AND NOT COMMDRIVER_USE_CURL)
  target_link_libraries(commdriver INTERFACE winhttp)
else()
  find_package(CURL REQUIRED)
  target_link_libraries(commdriver INTERFACE CURL::libcurl)
  target_compile_definitions(commdriver INTERFACE COMMDRIVER_USE_CURL=1)
endif()

find_package(Threads REQUIRED)
target_link_libraries(commdriver INTERFACE Threads::Threads)

if(COMMDRIVER_BUILD_EXAMPLES)
  add_executable(heartbeat_example examples/heartbeat_example.cpp)
  target_link_libraries(heartbeat_example PRIVATE commdriver::commdriver)
endif()

if(COMMDRIVER_BUILD_TESTS)
  # Run with: node ../tools/run-cpp-test.mjs <path to integration_test>
  add_executable(integration_test tests/integration_test.cpp)
  target_link_libraries(integration_test PRIVATE commdriver::commdriver)
endif()
