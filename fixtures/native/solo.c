
#include <stdint.h>

struct sample_out {
    int32_t reading;
    int32_t flags;
    int32_t scale;
};

/*
 * A build that provides only the new interface.  The default lookup and an
 * explicit HEAT_2.0 lookup legitimately share one address here; the absent
 * HEAT_1.0 interface must not inherit either lookup's evidence.
 */
int read_v2(int32_t count, int32_t spread, int32_t gain, struct sample_out *out) {
    if (count > 4000) return 9;
    out->reading = (count * spread * gain + 50) / 100;
    out->flags = out->reading == 0 ? 1 : 0;
    out->scale = 100;
    return 0;
}
__asm__(".symver read_v2,heat_read@@HEAT_2.0");
