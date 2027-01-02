/* Generic VOPR-style DST over the generated native release/checked core. */
#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include "speckl_abi.h"

static uint64_t rnd(uint64_t *x) {
  uint64_t z = (*x += 0x9e3779b97f4a7c15ULL);
  z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
  z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
  return z ^ (z >> 31);
}

typedef struct { uint32_t action; uint32_t nargs; int64_t args[SPECKL_MAX_PARAMS]; } Ev;

static uint32_t broken_mask(const SpecklState *s) {
  uint32_t m = 0;
  uint32_t n = speckl_invariant_count();
  if (n > 32) n = 32;
  for (uint32_t i = 0; i < n; i++) if (!speckl_invariant_at(s, i)) m |= 1u << i;
  return m;
}

int main(int argc, char **argv) {
  uint64_t seed0 = 1, runs = 1000, steps = 40;
  const char *fails = NULL;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--seed0") == 0 && i + 1 < argc) seed0 = strtoull(argv[++i], NULL, 10);
    else if (strcmp(argv[i], "--runs") == 0 && i + 1 < argc) runs = strtoull(argv[++i], NULL, 10);
    else if (strcmp(argv[i], "--steps") == 0 && i + 1 < argc) steps = strtoull(argv[++i], NULL, 10);
    else if (strcmp(argv[i], "--fails") == 0 && i + 1 < argc) fails = argv[++i];
  }
  if (speckl_invariant_count() == 0) {
    fprintf(stderr, "native dst: spec has zero invariants; refusing to run an unchecked simulation\n");
    return 2;
  }
  if (speckl_invariant_count() > 32) {
    fprintf(stderr, "native dst: spec has more than 32 invariants; refusing to run a partial check\n");
    return 2;
  }
  if (speckl_action_count() > 64) {
    fprintf(stderr, "native dst: spec has more than 64 actions; refusing to run a partial simulation\n");
    return 2;
  }
  FILE *ff = fails ? fopen(fails, "w") : NULL;
  uint64_t violated = 0, total_steps = 0, unique = 0;
  uint32_t seen_fail[256];
  uint32_t seen_n = 0;
  uint64_t cover[512];
  uint32_t cover_n = 0;
  uint32_t nact = speckl_action_count();
  for (uint64_t r = 0; r < runs; r++) {
    uint64_t rng = seed0 + r * 0x9e3779b97f4a7c15ULL;
    uint32_t weight[64];
    for (uint32_t a = 0; a < nact && a < 64; a++) weight[a] = 1 + (uint32_t)(rnd(&rng) % 8);
    SpecklState s;
    speckl_init(&s);
    Ev trace[256];
    uint32_t tlen = 0;
    uint32_t hit = 0;
    for (uint64_t k = 0; k < steps; k++) {
      uint32_t sum = 0;
      for (uint32_t a = 0; a < nact && a < 64; a++) sum += weight[a];
      uint32_t pick = (uint32_t)(rnd(&rng) % (sum ? sum : 1));
      uint32_t act = 0, acc = 0;
      for (uint32_t a = 0; a < nact && a < 64; a++) { acc += weight[a]; if (pick < acc) { act = a; break; } }
      uint32_t nargs = speckl_action_arity(act);
      int64_t args[SPECKL_MAX_PARAMS];
      memset(args, 0, sizeof args);
      for (uint32_t i = 0; i < nargs; i++) args[i] = (int64_t)(rnd(&rng) % 7);
      int64_t ret = -1;
      int32_t st = SPECKL_STEP(&s, act, args, nargs, &ret);
      total_steps++;
      if (tlen < 256) { trace[tlen].action = act; trace[tlen].nargs = nargs; memcpy(trace[tlen].args, args, sizeof args); tlen++; }
      if (st == SPECKL_OK) {
        uint64_t h = 1469598103934665603ULL;
        char canon[1024];
        speckl_canon(&s, canon, sizeof canon);
        for (char *p = canon; *p; p++) { h ^= (unsigned char)*p; h *= 1099511628211ULL; }
        int known = 0;
        for (uint32_t c = 0; c < cover_n; c++) if (cover[c] == h) { known = 1; break; }
        if (!known && cover_n < 512) { cover[cover_n++] = h; unique++; }
        uint32_t m = broken_mask(&s);
        if (m) { hit = m; break; }
      }
    }
    if (hit) {
      /* shrink: drop one event at a time while the failure remains */
      int changed = 1;
      while (changed && tlen > 0) {
        changed = 0;
        for (uint32_t drop = 0; drop < tlen; drop++) {
          SpecklState t;
          speckl_init(&t);
          uint32_t m = 0;
          for (uint32_t i = 0; i < tlen; i++) {
            if (i == drop) continue;
            int64_t ret = -1;
            if (SPECKL_STEP(&t, trace[i].action, trace[i].args, trace[i].nargs, &ret) == SPECKL_OK) m = broken_mask(&t);
          }
          if (m) {
            for (uint32_t i = drop; i + 1 < tlen; i++) trace[i] = trace[i + 1];
            tlen--;
            hit = m;
            changed = 1;
            break;
          }
        }
      }
      uint32_t key = hit ^ (tlen * 16777619u);
      int dup = 0;
      for (uint32_t sidx = 0; sidx < seen_n; sidx++) if (seen_fail[sidx] == key) { dup = 1; break; }
      if (dup) continue;
      if (seen_n < 256) seen_fail[seen_n++] = key;
      violated++;
      if (ff) {
        fprintf(ff, "{\"seed\":%llu,\"mask\":%u,\"len\":%u,\"shrunk\":%u,\"invariants\":[",
                (unsigned long long)(seed0 + r), hit, tlen, tlen);
        int first = 1;
        for (uint32_t i = 0; i < speckl_invariant_count() && i < 32; i++) {
          if (hit & (1u << i)) {
            fprintf(ff, "%s\"%s\"", first ? "" : ",", speckl_invariant_name(i));
            first = 0;
          }
        }
        fprintf(ff, "]}\n");
      }
    }
  }
  if (ff) fclose(ff);
  printf("{\"spec\":\"%s\",\"runs\":%llu,\"steps\":%llu,\"violations\":%llu,\"coverage\":%llu}\n",
         SPECKL_SPEC_NAME, (unsigned long long)runs, (unsigned long long)total_steps, (unsigned long long)violated, (unsigned long long)unique);
  return violated ? 1 : 0;
}
