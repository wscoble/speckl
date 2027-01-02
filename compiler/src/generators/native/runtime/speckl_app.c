/* 12-factor process runtime: env, flags, PORT, JSON logs, SIGTERM, exit 78. */
#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <signal.h>
#include <stdint.h>
#include "speckl_abi.h"
#include "speckl_config.h"
#include "speckl_http.h"

static volatile sig_atomic_t stop_flag = 0;
static void on_term(int sig) { (void)sig; stop_flag = 1; speckl_http_request_stop(); }

static void log_json(FILE *out, const char *level, const char *event, const char *fields) {
  fprintf(out, "{\"level\":\"%s\",\"event\":\"%s\"%s%s}\n", level, event, fields && fields[0] ? "," : "", fields ? fields : "");
}

static int parse_port(const char *s, int *out) {
  char *end = NULL;
  long v = strtol(s, &end, 10);
  if (!s[0] || (end && *end) || v < 1 || v > 65535) return 0;
  *out = (int)v;
  return 1;
}

static int load_config(int argc, char **argv, int *port, int *listen, int *stdio_mode,
                       int *sim, uint64_t *seed, uint64_t *runs, uint64_t *steps) {
  *port = SPECKL_DEFAULT_PORT;
  *listen = 0;
  *stdio_mode = 0;
  *sim = 0;
  *seed = 1;
  *runs = 40;
  *steps = 20;
  int port_from_flag = 0;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--port") == 0 && i + 1 < argc) {
      if (!parse_port(argv[++i], port)) {
        log_json(stderr, "error", "config_invalid", "\"key\":\"port\"");
        return SPECKL_EX_CONFIG;
      }
      port_from_flag = 1;
    } else if (strcmp(argv[i], "--listen") == 0) {
      *listen = 1;
    } else if (strcmp(argv[i], "--stdio") == 0) {
      *stdio_mode = 1;
    } else if (strcmp(argv[i], "--sim") == 0) {
      *sim = 1;
    } else if (strcmp(argv[i], "--seed") == 0 && i + 1 < argc) {
      *seed = strtoull(argv[++i], NULL, 10);
    } else if (strcmp(argv[i], "--runs") == 0 && i + 1 < argc) {
      *runs = strtoull(argv[++i], NULL, 10);
    } else if (strcmp(argv[i], "--steps") == 0 && i + 1 < argc) {
      *steps = strtoull(argv[++i], NULL, 10);
    } else if (strcmp(argv[i], "--help") == 0) {
      printf("usage: %s [--port N] [--listen] [--stdio] [--sim --seed N] [ACTION ...]\n", argv[0]);
      printf("config: PORT / --port (1..65535), default %d\n", SPECKL_DEFAULT_PORT);
      return -1;
    }
  }
  if (*listen && *stdio_mode) {
    log_json(stderr, "error", "config_invalid", "\"key\":\"OneInputMode\"");
    return SPECKL_EX_CONFIG;
  }
  if (!port_from_flag) {
    const char *env = getenv("PORT");
    if (env && env[0] && !parse_port(env, port)) {
      log_json(stderr, "error", "config_invalid", "\"key\":\"PORT\"");
      return SPECKL_EX_CONFIG;
    }
  }
  return 0;
}

static int apply_named(SpecklState *s, const char *name) {
  int32_t id = speckl_action_id(name);
  if (id < 0) {
    log_json(stdout, "warn", "unknown_action", "");
    return 1;
  }
  int64_t ret = -1;
  int32_t st = SPECKL_STEP(s, (uint32_t)id, NULL, 0, &ret);
  char fields[256];
  snprintf(fields, sizeof fields, "\"action\":\"%s\",\"status\":%d,\"ret\":%lld,\"invariant\":%d",
           name, st, (long long)ret, speckl_invariant(s));
  log_json(stdout, st == SPECKL_OK ? "info" : "warn", "step", fields);
  return st == SPECKL_OK ? 0 : 1;
}

int main(int argc, char **argv) {
  signal(SIGTERM, on_term);
  signal(SIGINT, on_term);
  int port = 0, listen_mode = 0, stdio_mode = 0, sim = 0;
  uint64_t seed = 1, runs = 40, steps = 20;
  int cfg = load_config(argc, argv, &port, &listen_mode, &stdio_mode, &sim, &seed, &runs, &steps);
  if (cfg == -1) return 0;
  if (cfg != 0) return cfg;
  if (sim) return speckl_http_sim(seed, runs, steps);
  if (listen_mode) return speckl_http_listen(port);
  SpecklState s;
  speckl_init(&s);
  if (stdio_mode) {
    char line[256];
    while (!stop_flag && fgets(line, sizeof line, stdin)) {
      line[strcspn(line, "\r\n")] = 0;
      if (line[0]) apply_named(&s, line);
    }
    log_json(stdout, "info", "shutdown", "");
    return 0;
  }
  for (int i = 1; i < argc; i++) {
    if (argv[i][0] == '-') {
      if (strcmp(argv[i], "--port") == 0 || strcmp(argv[i], "--seed") == 0 ||
          strcmp(argv[i], "--runs") == 0 || strcmp(argv[i], "--steps") == 0) i++;
      continue;
    }
    apply_named(&s, argv[i]);
  }
  return 0;
}
