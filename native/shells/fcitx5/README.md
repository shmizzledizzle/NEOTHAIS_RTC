# Neothais Flick-12 for Fcitx5 (Linux)

A thin Fcitx5 addon around the Rust core: keys go to `ja-ffi`, and the preedit, candidates and
commits come back out through Fcitx5's input panel. All input logic and its tests live in
`native/crates/ja-core`.

## Build and install

Needs `fcitx5-devel cmake gcc-c++ extra-cmake-modules` (openSUSE package names) and cargo.
Fcitx5 5.1+ headers require C++20.

```sh
cd native/shells/fcitx5
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/usr
cmake --build build -j          # also runs `cargo build --release -p ja-ffi`
sudo cmake --install build      # uninstall: sudo xargs rm < build/install_manifest.txt
```

That installs:
- `libneothais.so` into `/usr/lib64/fcitx5`
- the addon and input-method confs into `/usr/share/fcitx5/{addon,inputmethod}`
- the dictionary and its licence into `/usr/share/fcitx5/neothais`

## Enable (KDE Plasma, Wayland)

1. System Settings → Keyboard → Virtual Keyboard → **Fcitx 5**.
2. System Settings → Input Method (or `fcitx5-configtool`): add **Neothais Flick-12**.
3. Switch to it with Ctrl+Space.

## Where things live

- **Dictionary:** looked up as `neothais/mozc-oss.ntjd` in Fcitx5's data directories. `NEOTHAIS_DICT=/path/to/file` overrides it. Without a dictionary, kana input still works with no conversion.
- **What it learns:** `~/.local/share/fcitx5/neothais/user.txt`, a plain text file. Delete it to forget. It is written every 20 commits and when the method is switched off.
- **Logs:** run `fcitx5 -r --verbose=neothais=5` to see the dictionary load and any errors.

## Testing without installing

```sh
cmake --install build --prefix /tmp/nt-stage
FCITX_ADDON_DIRS=/tmp/nt-stage/lib64/fcitx5:/usr/lib64/fcitx5 \
XDG_DATA_DIRS=/tmp/nt-stage/share:/usr/share fcitx5 -r --verbose=neothais=5
```
