/* 12-factor process runtime: env, flags, PORT, JSON logs, SIGTERM, exit 78. */
#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <signal.h>
#include <unistd.h>
#include <stdint.h>
#include <sys/socket.h>
#include <sys/select.h>
#include <sys/time.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include "speckl_abi.h"
#include "speckl_config.h"

static volatile sig_atomic_t stop_flag = 0;
static void on_term(int sig) { (void)sig; stop_flag = 1; }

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

static int load_config(int argc, char **argv, int *port, int *listen, int *stdio_mode) {
  *port = SPECKL_DEFAULT_PORT;
  *listen = 0;
  *stdio_mode = 0;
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
    } else if (strcmp(argv[i], "--help") == 0) {
      printf("usage: %s [--port N] [--listen] [--stdio] [ACTION ...]\n", argv[0]);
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

static int serve(int port) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return 1;
  int yes = 1;
  setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof yes);
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof addr);
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_ANY);
  addr.sin_port = htons((uint16_t)port);
  if (bind(fd, (struct sockaddr *)&addr, sizeof addr) < 0) { perror("bind"); return 1; }
  if (listen(fd, 16) < 0) return 1;
  char fields[64];
  snprintf(fields, sizeof fields, "\"port\":%d", port);
  log_json(stdout, "info", "listening", fields);
  SpecklState s;
  speckl_init(&s);
  while (!stop_flag) {
    fd_set rfds;
    FD_ZERO(&rfds);
    FD_SET(fd, &rfds);
    struct timeval tv = { .tv_sec = 0, .tv_usec = 200000 };
    int sel = select(fd + 1, &rfds, NULL, NULL, &tv);
    if (sel <= 0) continue;
    int c = accept(fd, NULL, NULL);
    if (c < 0) continue;
    char buf[1024];
    ssize_t n = read(c, buf, sizeof buf - 1);
    if (n < 0) n = 0;
    buf[n] = 0;
    const char *resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n";
    if (strncmp(buf, "GET /healthz", 12) == 0) {
      resp = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok";
    } else if (strncmp(buf, "GET /state", 10) == 0) {
      char body[4096];
      speckl_canon(&s, body, sizeof body);
      char out[4300];
      snprintf(out, sizeof out, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: %zu\r\n\r\n%s", strlen(body), body);
      write(c, out, strlen(out));
      close(c);
      continue;
    } else if (strncmp(buf, "POST /event", 11) == 0) {
      char *p = strstr(buf, "\"action\"");
      char name[64] = {0};
      if (p) {
        p = strchr(p + 8, '"');
        if (p) {
          p++;
          char *e = strchr(p, '"');
          if (e && (size_t)(e - p) < sizeof name) { memcpy(name, p, (size_t)(e - p)); }
        }
      }
      int32_t id = speckl_action_id(name);
      int64_t ret = -1;
      int32_t st = id < 0 ? SPECKL_UNKNOWN_ACTION : SPECKL_STEP(&s, (uint32_t)id, NULL, 0, &ret);
      resp = st == SPECKL_OK ? "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"
           : st == SPECKL_REFUSED ? "HTTP/1.1 409 Conflict\r\nContent-Length: 7\r\n\r\nrefused"
           : "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n";
    }
    write(c, resp, strlen(resp));
    close(c);
  }
  log_json(stdout, "info", "shutdown", "");
  close(fd);
  return 0;
}

int main(int argc, char **argv) {
  signal(SIGTERM, on_term);
  signal(SIGINT, on_term);
  int port = 0, listen_mode = 0, stdio_mode = 0;
  int cfg = load_config(argc, argv, &port, &listen_mode, &stdio_mode);
  if (cfg == -1) return 0;
  if (cfg != 0) return cfg;
  if (listen_mode) return serve(port);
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
      if (strcmp(argv[i], "--port") == 0) i++;
      continue;
    }
    apply_named(&s, argv[i]);
  }
  return 0;
}
