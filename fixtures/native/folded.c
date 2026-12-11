
#include <stdint.h>

struct sample_out {
    int32_t reading;
    int32_t flags;
    int32_t scale;
};

/*
 * A size-optimised build that folds both ABI exports onto one body.  The
 * single body implements the HEAT_2.0 contract, so the HEAT_1.0 declaration
 * shares its address but cannot satisfy the HEAT_1.0 output contract.
 */
int read_folded(int32_t count, int32_t spread, int32_t gain, struct sample_out *out) {
    if (count > 4000) return 9;
    out->reading = (count * spread * gain + 50) / 100;
    out->flags = out->reading == 0 ? 1 : 0;
    out->scale = 100;
    return 0;
}
__asm__(".symver read_folded,heat_read@HEAT_1.0");
__asm__(".symver read_folded,heat_read@@HEAT_2.0");
