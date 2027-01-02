/* Replay, benchmark, and invariant harness for a generated native speck. */
#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <time.h>
#include "speckl_abi.h"

static double now_sec(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (double)t.tv_sec + (double)t.tv_nsec / 1e9;
}

static int run_replay(const char *path) {
  FILE *f = fopen(path, "r");
  if (!f) { perror(path); return 66; }
  SpecklState s;
  speckl_init(&s);
  char line[1024];
  char canon[4096];
  while (fgets(line, sizeof line, f)) {
    if (line[0] == '#' || line[0] == '\n' || line[0] == '\r') continue;
    if (strncmp(line, "init", 4) == 0) {
      speckl_init(&s);
      speckl_canon(&s, canon, sizeof canon);
      printf("init %d %s\n", speckl_invariant(&s), canon);
    } else if (strncmp(line, "inv", 3) == 0) {
      printf("inv %d\n", speckl_invariant(&s));
      for (uint32_t i = 0; i < speckl_invariant_count(); i++) {
        if (!speckl_invariant_at(&s, i)) printf("broken %s\n", speckl_invariant_name(i));
      }
    } else if (strncmp(line, "step ", 5) == 0) {
      int64_t args[SPECKL_MAX_PARAMS];
      memset(args, 0, sizeof args);
      char *p = line + 5;
      char *end = NULL;
      long id = strtol(p, &end, 10);
      uint32_t nargs = 0;
      p = end;
      while (*p) {
        while (*p == ' ' || *p == '\t') p++;
        if (*p == '\n' || *p == '\r' || *p == '\0') break;
        if (nargs >= SPECKL_MAX_PARAMS) {
          fprintf(stderr, "replay: too many arguments\n");
          fclose(f);
          return 65;
        }
        args[nargs++] = strtoll(p, &end, 10);
        if (end == p) break;
        p = end;
      }
      int64_t ret = -1;
      uint32_t uid = id < 0 ? 0xffffffffu : (uint32_t)id;
      int32_t st = SPECKL_STEP(&s, uid, args, nargs, &ret);
      speckl_canon(&s, canon, sizeof canon);
      printf("step %ld %d %lld %d %s\n", id, st, (long long)ret, speckl_invariant(&s), canon);
    } else {
      fprintf(stderr, "replay: bad line: %s", line);
      fclose(f);
      return 65;
    }
  }
  fclose(f);
  return 0;
}

static int run_bench_file(const char *path, int reps) {
  FILE *f = fopen(path, "rb");
  if (!f) { perror(path); return 66; }
  fseek(f, 0, SEEK_END);
  long bytes = ftell(f);
  fseek(f, 0, SEEK_SET);
  size_t n = (size_t)bytes / sizeof(SpecklEvent);
  SpecklEvent *ev = malloc(n * sizeof(SpecklEvent));
  if (!ev) { fclose(f); return 71; }
  if (fread(ev, sizeof(SpecklEvent), n, f) != n) { free(ev); fclose(f); return 66; }
  fclose(f);
  SpecklState s;
  speckl_init(&s);
  for (size_t i = 0; i < n && i < 100000; i++) {
    int64_t r = -1;
    SPECKL_STEP(&s, ev[i].action, ev[i].args, ev[i].nargs, &r);
  }
  double best = 1e30;
  uint64_t fired = 0;
  for (int rep = 0; rep < reps; rep++) {
    speckl_init(&s);
    fired = 0;
    double t0 = now_sec();
    for (size_t i = 0; i < n; i++) {
      int64_t r = -1;
      if (SPECKL_STEP(&s, ev[i].action, ev[i].args, ev[i].nargs, &r) == SPECKL_OK) fired++;
    }
    double dt = now_sec() - t0;
    if (dt < best) best = dt;
  }
  volatile int sink = speckl_invariant(&s);
  printf("{\"spec\":\"%s\",\"events\":%zu,\"fired\":%llu,\"seconds\":%.6f,\"per_second\":%.0f,\"sink\":%d}\n",
         SPECKL_SPEC_NAME, n, (unsigned long long)fired, best, (double)n / best, sink);
  free(ev);
  return 0;
}

int main(int argc, char **argv) {
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--replay") == 0 && i + 1 < argc) return run_replay(argv[i + 1]);
    if (strcmp(argv[i], "--bench-file") == 0 && i + 1 < argc) {
      int reps = (i + 2 < argc) ? atoi(argv[i + 2]) : 5;
      return run_bench_file(argv[i + 1], reps);
    }
  }
  fprintf(stderr, "usage: %s --replay FILE | --bench-file FILE [reps]\n", argv[0]);
  return 64;
}
