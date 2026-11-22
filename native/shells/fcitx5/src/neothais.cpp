/*
 * Neothais Flick-12 for Fcitx5.
 *
 * A thin shell: keys go to the Rust core through neothais_ja.h, and the core's preedit,
 * candidates and commits come back out through Fcitx5's input panel. All input logic
 * lives in native/crates/ja-core.
 *
 * One core engine serves every input context. Focus changes reach the engine as
 * deactivate/reset first, and those commit what was showing, so no composition carries
 * over from one window into the next.
 *
 * Fcitx5's own candidate UI (classicui, or KDE's kimpanel) positions the popup from the
 * client's cursor rectangle and flips it above the text when there is no room below.
 */

#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <iterator>
#include <memory>
#include <string>
#include <vector>

#include <fcitx-utils/fs.h>
#include <fcitx-utils/key.h>
#include <fcitx-utils/keysym.h>
#include <fcitx-utils/log.h>
#include <fcitx-utils/standardpaths.h>
#include <fcitx/addonfactory.h>
#include <fcitx/addonmanager.h>
#include <fcitx/candidatelist.h>
#include <fcitx/inputcontext.h>
#include <fcitx/inputmethodengine.h>
#include <fcitx/inputpanel.h>
#include <fcitx/instance.h>
#include <fcitx/text.h>
#include <fcitx/userinterfacemanager.h>

#include "neothais_ja.h"

namespace {

FCITX_DEFINE_LOG_CATEGORY(neothais_log, "neothais");
#define NT_INFO() FCITX_LOGC(neothais_log, Info)
#define NT_WARN() FCITX_LOGC(neothais_log, Warn)

/* Free a char* from the core when it goes out of scope. */
struct CoreString {
    char *p;
    explicit CoreString(char *s) : p(s) {}
    ~CoreString() { nt_string_free(p); }
    CoreString(const CoreString &) = delete;
    CoreString &operator=(const CoreString &) = delete;
    explicit operator bool() const { return p != nullptr; }
};

std::string readFile(const std::string &path) {
    std::ifstream in(path, std::ios::binary);
    return std::string(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
}

bool writeFileAtomically(const std::string &path, const std::string &data) {
    std::string tmp = path + ".tmp";
    {
        std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
        if (!out) {
            return false;
        }
        out << data;
        if (!out.flush()) {
            return false;
        }
    }
    return std::rename(tmp.c_str(), path.c_str()) == 0;
}

class NeothaisEngine;

/* A popup entry. Clicking it is the same as pressing its digit. */
class NeothaisCandidate : public fcitx::CandidateWord {
public:
    NeothaisCandidate(NeothaisEngine *engine, int index, std::string text)
        : fcitx::CandidateWord(fcitx::Text(std::move(text))), engine_(engine), index_(index) {}
    void select(fcitx::InputContext *ic) const override;

private:
    NeothaisEngine *engine_;
    int index_;
};

class NeothaisEngine : public fcitx::InputMethodEngineV2 {
public:
    explicit NeothaisEngine(fcitx::Instance *instance) : instance_(instance) {
        const auto &sp = fcitx::StandardPaths::global();

        std::string dictPath;
        if (const char *env = std::getenv("NEOTHAIS_DICT")) {
            dictPath = env;
        } else {
            dictPath = sp.locate(fcitx::StandardPathsType::PkgData, "neothais/mozc-oss.ntjd").string();
        }
        std::string dict = dictPath.empty() ? std::string() : readFile(dictPath);

        userPath_ = (sp.userDirectory(fcitx::StandardPathsType::PkgData) / "neothais" / "user.txt").string();
        std::string user = readFile(userPath_);

        char *error = nullptr;
        core_ = nt_engine_new(reinterpret_cast<const uint8_t *>(dict.data()), dict.size(),
                              user.empty() ? nullptr : user.c_str(), &error);
        CoreString err(error);
        if (err) {
            NT_WARN() << "dictionary " << dictPath << " rejected: " << err.p << "; kana only";
        } else if (dict.empty()) {
            NT_WARN() << "no dictionary found (looked for neothais/mozc-oss.ntjd); kana only";
        } else {
            NT_INFO() << "loaded " << dictPath << " (" << dict.size() / 1000000 << " MB)";
        }
    }

    ~NeothaisEngine() override {
        saveUser();
        nt_engine_free(core_);
    }

    void keyEvent(const fcitx::InputMethodEntry &, fcitx::KeyEvent &event) override {
        if (event.isRelease()) {
            return;
        }
        uint32_t key = 0, ch = 0, mods = 0;
        if (!translate(event.key(), key, ch, mods)) {
            return; /* bare modifier keys and the like */
        }
        auto *ic = event.inputContext();
        bool handled = nt_engine_key(core_, key, ch, mods);
        commit(ic);
        update(ic);
        if (handled) {
            event.filterAndAccept();
        }
    }

    void activate(const fcitx::InputMethodEntry &, fcitx::InputContextEvent &event) override {
        update(event.inputContext());
    }

    void deactivate(const fcitx::InputMethodEntry &entry, fcitx::InputContextEvent &event) override {
        reset(entry, event);
        saveUser();
    }

    /* Focus out, a click that moves the cursor, a client reset: commit what is showing,
     * rather than throw away text the user can see. */
    void reset(const fcitx::InputMethodEntry &, fcitx::InputContextEvent &event) override {
        auto *ic = event.inputContext();
        nt_engine_flush(core_);
        commit(ic);
        update(ic);
    }

    /* Pick item `index` of the popup, as if its digit had been pressed. */
    void pick(fcitx::InputContext *ic, int index) {
        if (index < 0 || index > 8) {
            return;
        }
        nt_engine_key(core_, NT_KEY_CHAR, '1' + index, 0);
        commit(ic);
        update(ic);
    }

private:
    static bool translate(const fcitx::Key &k, uint32_t &key, uint32_t &ch, uint32_t &mods) {
        auto states = k.states();
        if (states.test(fcitx::KeyState::Shift)) mods |= NT_MOD_SHIFT;
        if (states.test(fcitx::KeyState::Ctrl)) mods |= NT_MOD_CTRL;
        if (states.test(fcitx::KeyState::Alt) || states.test(fcitx::KeyState::Super)) mods |= NT_MOD_ALT;
        if (k.isModifier()) {
            return false;
        }
        switch (k.sym()) {
        case FcitxKey_Left: case FcitxKey_KP_Left: key = NT_KEY_LEFT; return true;
        case FcitxKey_Up: case FcitxKey_KP_Up: key = NT_KEY_UP; return true;
        case FcitxKey_Right: case FcitxKey_KP_Right: key = NT_KEY_RIGHT; return true;
        case FcitxKey_Down: case FcitxKey_KP_Down: key = NT_KEY_DOWN; return true;
        case FcitxKey_space: key = NT_KEY_SPACE; return true;
        case FcitxKey_Return: case FcitxKey_KP_Enter: key = NT_KEY_ENTER; return true;
        case FcitxKey_Tab: key = NT_KEY_TAB; return true;
        case FcitxKey_ISO_Left_Tab: key = NT_KEY_TAB; mods |= NT_MOD_SHIFT; return true;
        case FcitxKey_BackSpace: key = NT_KEY_BACKSPACE; return true;
        case FcitxKey_Escape: key = NT_KEY_ESCAPE; return true;
        default: break;
        }
        if (k.sym() >= FcitxKey_F1 && k.sym() <= FcitxKey_F12) {
            key = NT_KEY_F1 + (k.sym() - FcitxKey_F1);
            return true;
        }
        uint32_t u = fcitx::Key::keySymToUnicode(k.sym());
        if (u >= 0x20 && u != 0x7f) {
            key = NT_KEY_CHAR;
            ch = u;
            return true;
        }
        key = NT_KEY_OTHER;
        return true;
    }

    void commit(fcitx::InputContext *ic) {
        CoreString text(nt_engine_take_commit(core_));
        if (text) {
            ic->commitString(text.p);
            if (++commitsSinceSave_ >= 20) {
                saveUser();
            }
        }
    }

    void update(fcitx::InputContext *ic) {
        auto &panel = ic->inputPanel();
        panel.reset();

        fcitx::Text preedit;
        size_t bytes = 0;
        for (size_t i = 0, n = nt_preedit_count(core_); i < n; ++i) {
            const char *seg = nt_preedit_text(core_, i);
            fcitx::TextFormatFlags fmt = fcitx::TextFormatFlag::Underline;
            switch (nt_preedit_style(core_, i)) {
            case NT_STYLE_PENDING: fmt |= fcitx::TextFormatFlag::Bold; break;
            case NT_STYLE_FOCUSED: fmt |= fcitx::TextFormatFlag::HighLight; break;
            default: break;
            }
            preedit.append(seg, fmt);
            bytes += std::char_traits<char>::length(seg);
        }
        preedit.setCursor(static_cast<int>(bytes)); /* the caret is always at the end */
        if (ic->capabilityFlags().test(fcitx::CapabilityFlag::Preedit)) {
            panel.setClientPreedit(preedit);
        } else {
            panel.setPreedit(preedit);
        }

        if (nt_popup_visible(core_)) {
            if (const char *guide = nt_popup_guide(core_)) {
                panel.setAuxUp(fcitx::Text(guide));
            }
            size_t page = 0, pages = 1;
            nt_popup_page(core_, &page, &pages);
            if (pages > 1) {
                panel.setAuxDown(fcitx::Text(std::to_string(page + 1) + "/" + std::to_string(pages)));
            }
            size_t count = nt_popup_count(core_);
            if (count > 0) {
                auto list = std::make_unique<fcitx::CommonCandidateList>();
                list->setLabels({"1", "2", "3", "4", "5", "6", "7", "8", "9"});
                /* Predictions read like the phone's suggestion strip; candidates are a list. */
                list->setLayoutHint(nt_popup_kind(core_) == NT_POPUP_CANDIDATES
                                        ? fcitx::CandidateLayoutHint::Vertical
                                        : fcitx::CandidateLayoutHint::Horizontal);
                for (size_t i = 0; i < count; ++i) {
                    list->append<NeothaisCandidate>(this, static_cast<int>(i), nt_popup_item(core_, i));
                }
                int sel = nt_popup_selected(core_);
                if (sel >= 0) {
                    list->setGlobalCursorIndex(sel);
                }
                panel.setCandidateList(std::move(list));
            }
        }

        ic->updatePreedit();
        ic->updateUserInterface(fcitx::UserInterfaceComponent::InputPanel);
    }

    void saveUser() {
        CoreString text(nt_engine_user_text(core_));
        commitsSinceSave_ = 0;
        if (!text) {
            return;
        }
        auto dir = userPath_.substr(0, userPath_.rfind('/'));
        fcitx::fs::makePath(dir);
        if (!writeFileAtomically(userPath_, text.p)) {
            NT_WARN() << "could not save " << userPath_;
        }
    }

    fcitx::Instance *instance_;
    NtEngine *core_ = nullptr;
    std::string userPath_;
    int commitsSinceSave_ = 0;
};

void NeothaisCandidate::select(fcitx::InputContext *ic) const { engine_->pick(ic, index_); }

class NeothaisFactory : public fcitx::AddonFactory {
public:
    fcitx::AddonInstance *create(fcitx::AddonManager *manager) override {
        return new NeothaisEngine(manager->instance());
    }
};

} // namespace

FCITX_ADDON_FACTORY_V2_BACKWARDS(neothais, NeothaisFactory);
