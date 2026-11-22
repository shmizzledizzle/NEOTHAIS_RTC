/*
 * Neothais Flick-12 — C ABI over the Rust core (native/crates/ja-ffi/src/lib.rs).
 *
 * One engine per input context. After each state-changing call the engine snapshots its
 * preedit and popup; the `const char *` accessors borrow from that snapshot and stay valid
 * until the next state-changing call on the same engine. `char *` results belong to the
 * caller: free them with nt_string_free. All strings are UTF-8.
 */
#ifndef NEOTHAIS_JA_H
#define NEOTHAIS_JA_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct NtEngine NtEngine;

enum {
    NT_KEY_CHAR = 0, /* printable key; pass its Unicode character as `ch` */
    NT_KEY_LEFT = 1,
    NT_KEY_UP = 2,
    NT_KEY_RIGHT = 3,
    NT_KEY_DOWN = 4,
    NT_KEY_SPACE = 5,
    NT_KEY_ENTER = 6,
    NT_KEY_TAB = 7,
    NT_KEY_BACKSPACE = 8,
    NT_KEY_ESCAPE = 9,
    NT_KEY_F1 = 100, /* F1..F12 = 100..111 */
    NT_KEY_OTHER = 255
};

enum { NT_MOD_SHIFT = 1, NT_MOD_CTRL = 2, NT_MOD_ALT = 4 };

enum { NT_STYLE_PLAIN = 0, NT_STYLE_PENDING = 1, NT_STYLE_CONVERTED = 2, NT_STYLE_FOCUSED = 3 };

enum { NT_POPUP_PREDICTIONS = 0, NT_POPUP_CANDIDATES = 1 };

/* dict may be NULL (kana only). On a rejected dictionary the engine still comes back,
 * kana-only, and *error (if non-NULL) gets a message to free. */
NtEngine *nt_engine_new(const uint8_t *dict, size_t dict_len, const char *user_text, char **error);
void nt_engine_free(NtEngine *e);
void nt_string_free(char *s);

/* true: consumed. false: insert nt_engine_take_commit(), then forward the key. */
bool nt_engine_key(NtEngine *e, uint32_t key, uint32_t ch, uint32_t mods);
char *nt_engine_take_commit(NtEngine *e); /* NULL if nothing to insert */
bool nt_engine_active(NtEngine *e);
void nt_engine_flush(NtEngine *e); /* commit what is showing; then take_commit */
void nt_engine_reset(NtEngine *e); /* drop it */
void nt_engine_set_live_conversion(NtEngine *e, bool on);
bool nt_engine_has_dictionary(NtEngine *e);
char *nt_engine_user_text(NtEngine *e); /* NULL unless changed since last call */

size_t nt_preedit_count(NtEngine *e);
const char *nt_preedit_text(NtEngine *e, size_t i);
int32_t nt_preedit_style(NtEngine *e, size_t i);
size_t nt_preedit_caret(NtEngine *e); /* in Unicode characters */

bool nt_popup_visible(NtEngine *e);
int32_t nt_popup_kind(NtEngine *e);
size_t nt_popup_count(NtEngine *e);
const char *nt_popup_item(NtEngine *e, size_t i);
int32_t nt_popup_selected(NtEngine *e); /* -1: none */
void nt_popup_page(NtEngine *e, size_t *page, size_t *pages);
const char *nt_popup_guide(NtEngine *e); /* NULL: no pending kana */

/* Returns 0 if placed below the caret, 1 if above. */
int32_t nt_place_popup(int32_t caret_x, int32_t caret_y, int32_t caret_w, int32_t caret_h, int32_t w, int32_t h,
                       int32_t area_x, int32_t area_y, int32_t area_w, int32_t area_h, int32_t gap, int32_t *out_x,
                       int32_t *out_y);

#ifdef __cplusplus
}
#endif

#endif
