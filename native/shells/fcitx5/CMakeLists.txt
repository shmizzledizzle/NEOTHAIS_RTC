cmake_minimum_required(VERSION 3.16)
project(fcitx5-neothais VERSION 0.1.0 LANGUAGES CXX)

find_package(Fcitx5Core 5.0 REQUIRED)
include(GNUInstallDirs)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# The Rust core, built by cargo as a static library and linked into the addon.
set(NATIVE_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../..)
set(REPO_DIR ${NATIVE_DIR}/..)
set(JA_FFI_LIB ${NATIVE_DIR}/target/release/libja_ffi.a)
find_program(CARGO cargo HINTS $ENV{HOME}/.cargo/bin REQUIRED)
# Always runs; cargo itself decides whether anything changed.
add_custom_target(ja_ffi ALL
    COMMAND ${CARGO} build --release -p ja-ffi
    WORKING_DIRECTORY ${NATIVE_DIR}
    BYPRODUCTS ${JA_FFI_LIB}
    COMMENT "Building the Rust core (ja-ffi)")

add_library(neothais MODULE src/neothais.cpp)
add_dependencies(neothais ja_ffi)
target_include_directories(neothais PRIVATE ${NATIVE_DIR}/crates/ja-ffi/include)
target_link_libraries(neothais PRIVATE Fcitx5::Core ${JA_FFI_LIB} pthread dl m)
target_compile_options(neothais PRIVATE -Wall -Wextra)

install(TARGETS neothais DESTINATION ${CMAKE_INSTALL_LIBDIR}/fcitx5)
install(FILES neothais-addon.conf RENAME neothais.conf DESTINATION ${CMAKE_INSTALL_DATADIR}/fcitx5/addon)
install(FILES neothais-im.conf RENAME neothais.conf DESTINATION ${CMAKE_INSTALL_DATADIR}/fcitx5/inputmethod)
install(FILES
    ${REPO_DIR}/methods/flick12-ja-pc/data/mozc-oss.ntjd
    ${REPO_DIR}/methods/flick12-ja-pc/data/LICENSE-mozc-dictionary.txt
    DESTINATION ${CMAKE_INSTALL_DATADIR}/fcitx5/neothais)
