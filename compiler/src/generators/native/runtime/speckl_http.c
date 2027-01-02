/* HTTP/1.1 server: picohttpparser, JSON args, epoll loop, simulated network. */
#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <unistd.h>
#include <fcntl.h>
#include <stdint.h>
#include <ctype.h>
#include <strings.h>
#include <time.h>
#include <sys/socket.h>
#include <sys/epoll.h>
#include <sys/types.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include "vendor/picohttpparser.h"
#include "speckl_http.h"
#include "speckl_config.h"

#define SPECKL_MAX_REQ 8192
#define SPECKL_MAX_RESP 16384
#define SPECKL_MAX_CONN 256
#define SPECKL_MAX_HEADERS 32
#define SPECKL_SIM_PEND 8
#define SPECKL_DEFAULT_TIMEOUT_MS 5000

static volatile int http_stop = 0;
void speckl_http_request_stop(void) { http_stop = 1; }

static uint64_t rnd(uint64_t *x) {
  uint64_t z = (*x += 0x9e3779b97f4a7c15ULL);
  z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
  z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
  return z ^ (z >> 31);
}

static const char *skip_ws(const char *p, const char *end) {
  while (p < end && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) p++;
  return p;
}

static int json_get(const char *body, size_t n, const char *key, char *out, size_t out_n, int *kind) {
  const char *p = body, *end = body + n;
  p = skip_ws(p, end);
  if (p >= end || *p != '{') return 0;
  p++;
  while (p < end) {
    p = skip_ws(p, end);
    if (p < end && *p == '}') return 0;
    if (p >= end || *p != '"') return 0;
    p++;
    const char *ks = p;
    while (p < end && *p != '"') p++;
    if (p >= end) return 0;
    size_t klen = (size_t)(p - ks);
    p++;
    p = skip_ws(p, end);
    if (p >= end || *p != ':') return 0;
    p++;
    p = skip_ws(p, end);
    int match = (klen == strlen(key) && strncmp(ks, key, klen) == 0);
    if (p < end && *p == '"') {
      p++;
      const char *vs = p;
      while (p < end && *p != '"') p++;
      if (p >= end) return 0;
      if (match) {
        size_t vn = (size_t)(p - vs);
        if (vn >= out_n) return 0;
        memcpy(out, vs, vn); out[vn] = 0; *kind = SPECKL_P_STR; return 1;
      }
      p++;
    } else if (p < end && (*p == '-' || isdigit((unsigned char)*p))) {
      const char *vs = p;
      if (*p == '-') p++;
      while (p < end && isdigit((unsigned char)*p)) p++;
      if (match) {
        size_t vn = (size_t)(p - vs);
        if (vn >= out_n) return 0;
        memcpy(out, vs, vn); out[vn] = 0; *kind = SPECKL_P_INT; return 1;
      }
    } else if (p + 4 <= end && strncmp(p, "true", 4) == 0) {
      if (match) { snprintf(out, out_n, "1"); *kind = SPECKL_P_BOOL; return 1; }
      p += 4;
    } else if (p + 5 <= end && strncmp(p, "false", 5) == 0) {
      if (match) { snprintf(out, out_n, "0"); *kind = SPECKL_P_BOOL; return 1; }
      p += 5;
    } else {
      return 0;
    }
    p = skip_ws(p, end);
    if (p < end && *p == ',') { p++; continue; }
    if (p < end && *p == '}') return 0;
  }
  return 0;
}

static int query_get(const char *path, const char *key, char *out, size_t n) {
  const char *q = strchr(path, '?');
  if (!q) return 0;
  q++;
  size_t klen = strlen(key);
  while (*q) {
    if (strncmp(q, key, klen) == 0 && q[klen] == '=') {
      q += klen + 1;
      size_t i = 0;
      while (*q && *q != '&' && i + 1 < n) out[i++] = *q++;
      out[i] = 0;
      return 1;
    }
    while (*q && *q != '&') q++;
    if (*q == '&') q++;
  }
  return 0;
}

static int fill_args(const SpecklHttpMatch *m, const char *path, const char *body, size_t body_n, int64_t *args) {
  for (uint32_t i = 0; i < m->nargs; i++) {
    char raw[128];
    int kind = SPECKL_P_INT;
    raw[0] = 0;
    if (m->src[i] == SPECKL_SRC_PATH) {
      strncpy(raw, m->cap[i], sizeof raw - 1);
    } else if (m->src[i] == SPECKL_SRC_QUERY) {
      if (!query_get(path, m->field[i], raw, sizeof raw)) return 0;
    } else {
      if (!json_get(body, body_n, m->field[i], raw, sizeof raw, &kind)) return 0;
    }
    if (m->ptype[i] == SPECKL_P_STR) {
      uint32_t id = speckl_intern(raw);
      if (id == 0xffffffffu) return -1;
      args[i] = (int64_t)id;
    } else if (m->ptype[i] == SPECKL_P_BOOL) {
      if (strcmp(raw, "1") == 0 || strcmp(raw, "true") == 0) args[i] = 1;
      else if (strcmp(raw, "0") == 0 || strcmp(raw, "false") == 0) args[i] = 0;
      else return 0;
    } else {
      char *end = NULL;
      long long v = strtoll(raw, &end, 10);
      if (!raw[0] || (end && *end)) return 0;
      args[i] = (int64_t)v;
    }
  }
  return 1;
}

static int write_resp(char *out, size_t n, int status, const char *reason, const char *ctype, const char *body) {
  int len = (int)strlen(body);
  int w = snprintf(out, n, "HTTP/1.1 %d %s\r\nContent-Type: %s\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
                   status, reason, ctype, len, body);
  return w < 0 || (size_t)w >= n ? -1 : w;
}

int speckl_http_handle(SpecklState *s, const char *req, size_t req_len, char *out, size_t out_n) {
  const char *method, *path;
  size_t method_len, path_len, num_headers = SPECKL_MAX_HEADERS;
  int minor;
  struct phr_header headers[SPECKL_MAX_HEADERS];
  int pret = phr_parse_request(req, req_len, &method, &method_len, &path, &path_len, &minor, headers, &num_headers, 0);
  if (pret <= 0) return write_resp(out, out_n, 400, "Bad Request", "text/plain", "bad request");
  char meth[16], url[512];
  if (method_len >= sizeof meth || path_len >= sizeof url) return write_resp(out, out_n, 414, "URI Too Long", "text/plain", "uri too long");
  memcpy(meth, method, method_len); meth[method_len] = 0;
  memcpy(url, path, path_len); url[path_len] = 0;
  char path_only[512];
  strncpy(path_only, url, sizeof path_only - 1);
  path_only[sizeof path_only - 1] = 0;
  char *qs = strchr(path_only, '?');
  if (qs) *qs = 0;

  size_t content_len = 0;
  for (size_t i = 0; i < num_headers; i++) {
    if (headers[i].name && headers[i].name_len == 14 && strncasecmp(headers[i].name, "Content-Length", 14) == 0) {
      char tmp[32];
      size_t vn = headers[i].value_len < sizeof tmp - 1 ? headers[i].value_len : sizeof tmp - 1;
      memcpy(tmp, headers[i].value, vn); tmp[vn] = 0;
      content_len = (size_t)strtoul(tmp, NULL, 10);
    }
  }
  const char *body = req + pret;
  size_t have = req_len > (size_t)pret ? req_len - (size_t)pret : 0;
  if (content_len > have) return write_resp(out, out_n, 400, "Bad Request", "text/plain", "short body");
  if (content_len > 4096) return write_resp(out, out_n, 413, "Payload Too Large", "text/plain", "body too large");

  if (strcmp(meth, "GET") == 0 && strcmp(path_only, "/healthz") == 0) {
    return write_resp(out, out_n, 200, "OK", "text/plain", "ok");
  }
  if (!speckl_http_bound) return write_resp(out, out_n, 501, "Not Implemented", "text/plain", "no http binding");

  SpecklHttpMatch m;
  if (!speckl_http_match(meth, path_only, &m)) {
    return write_resp(out, out_n, 404, "Not Found", "text/plain", "not found");
  }
  char json[SPECKL_MAX_RESP / 2];
  if (m.kind == SPECKL_HTTP_STATE) {
    speckl_state_json(s, json, sizeof json);
    return write_resp(out, out_n, 200, "OK", "application/json", json);
  }
  if (m.kind == SPECKL_HTTP_QUERY) {
    if (!speckl_http_query_json(s, m.query, json, sizeof json)) {
      return write_resp(out, out_n, 404, "Not Found", "text/plain", "unknown query");
    }
    return write_resp(out, out_n, 200, "OK", "application/json", json);
  }
  int64_t args[SPECKL_MAX_PARAMS];
  memset(args, 0, sizeof args);
  int filled = fill_args(&m, url, body, content_len, args);
  if (filled == 0) return write_resp(out, out_n, 400, "Bad Request", "text/plain", "bad args");
  if (filled < 0) return write_resp(out, out_n, 400, "Bad Request", "text/plain", "unknown string");
  int64_t ret = -1;
  int32_t inv = 0;
  int32_t st = speckl_bridge_step(s, m.action, args, m.nargs, &ret, &inv);
  speckl_state_json(s, json, sizeof json);
  char payload[SPECKL_MAX_RESP / 2];
  snprintf(payload, sizeof payload, "{\"status\":%d,\"ret\":%lld,\"invariant\":%d,\"state\":%s}",
           st, (long long)ret, inv, json);
  if (st == SPECKL_OK) return write_resp(out, out_n, 200, "OK", "application/json", payload);
  if (st == SPECKL_REFUSED) {
    const char *reason = speckl_http_refuse == 422 ? "Unprocessable Entity" : "Conflict";
    return write_resp(out, out_n, speckl_http_refuse, reason, "application/json", payload);
  }
  if (st == SPECKL_OUT_OF_BOUNDS) return write_resp(out, out_n, 400, "Bad Request", "application/json", payload);
  return write_resp(out, out_n, 400, "Bad Request", "application/json", payload);
}

static int set_nonblock(int fd) {
  int fl = fcntl(fd, F_GETFL, 0);
  if (fl < 0) return -1;
  return fcntl(fd, F_SETFL, fl | O_NONBLOCK);
}

static int64_t now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static int parse_timeout_ms(int *out) {
  *out = SPECKL_DEFAULT_TIMEOUT_MS;
  const char *env = getenv("HTTP_TIMEOUT_MS");
  if (!env || !env[0]) return 1;
  char *end = NULL;
  long v = strtol(env, &end, 10);
  if (!env[0] || (end && *end) || v < 1 || v > 600000) return 0;
  *out = (int)v;
  return 1;
}

typedef struct Conn {
  int fd;
  char buf[SPECKL_MAX_REQ];
  size_t len;
  char out[SPECKL_MAX_RESP];
  size_t out_len;
  size_t out_off;
  int64_t last_ms;
} Conn;

static int find_conn(Conn *conns, int nconn, int fd) {
  for (int k = 0; k < nconn; k++) if (conns[k].fd == fd) return k;
  return -1;
}

static void close_conn(int ep, Conn *conns, int *nconn, int idx) {
  epoll_ctl(ep, EPOLL_CTL_DEL, conns[idx].fd, NULL);
  close(conns[idx].fd);
  conns[idx] = conns[*nconn - 1];
  (*nconn)--;
}

static int request_ready(const char *req, size_t n) {
  const char *method, *path;
  size_t method_len, path_len, num_headers = SPECKL_MAX_HEADERS;
  int minor;
  struct phr_header headers[SPECKL_MAX_HEADERS];
  int pret = phr_parse_request(req, n, &method, &method_len, &path, &path_len, &minor, headers, &num_headers, 0);
  if (pret == -2) return 0;
  if (pret <= 0) return 1;
  size_t content_len = 0;
  for (size_t i = 0; i < num_headers; i++) {
    if (headers[i].name && headers[i].name_len == 14 && strncasecmp(headers[i].name, "Content-Length", 14) == 0) {
      char tmp[32];
      size_t vn = headers[i].value_len < sizeof tmp - 1 ? headers[i].value_len : sizeof tmp - 1;
      memcpy(tmp, headers[i].value, vn); tmp[vn] = 0;
      content_len = (size_t)strtoul(tmp, NULL, 10);
    }
  }
  return n >= (size_t)pret + content_len;
}

static int flush_conn(Conn *c) {
  while (c->out_off < c->out_len) {
    ssize_t w = write(c->fd, c->out + c->out_off, c->out_len - c->out_off);
    if (w > 0) { c->out_off += (size_t)w; continue; }
    if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return 0;
    return -1;
  }
  return 1;
}

int speckl_http_listen(int port) {
  if (!speckl_http_bound) {
    fprintf(stderr, "{\"level\":\"error\",\"event\":\"no_http_binding\"}\n");
    return 1;
  }
  int timeout_ms = SPECKL_DEFAULT_TIMEOUT_MS;
  if (!parse_timeout_ms(&timeout_ms)) {
    fprintf(stderr, "{\"level\":\"error\",\"event\":\"config_invalid\",\"key\":\"HTTP_TIMEOUT_MS\"}\n");
    return SPECKL_EX_CONFIG;
  }
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return 1;
  int yes = 1;
  setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof yes);
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof addr);
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_ANY);
  addr.sin_port = htons((uint16_t)port);
  if (bind(fd, (struct sockaddr *)&addr, sizeof addr) < 0) { perror("bind"); close(fd); return 1; }
  if (listen(fd, 64) < 0) { close(fd); return 1; }
  set_nonblock(fd);
  int ep = epoll_create1(0);
  if (ep < 0) { close(fd); return 1; }
  struct epoll_event ev;
  ev.events = EPOLLIN;
  ev.data.fd = fd;
  epoll_ctl(ep, EPOLL_CTL_ADD, fd, &ev);
  printf("{\"level\":\"info\",\"event\":\"listening\",\"port\":%d}\n", port);
  fflush(stdout);
  SpecklState state;
  speckl_init(&state);
  Conn conns[SPECKL_MAX_CONN];
  int nconn = 0;
  while (!http_stop) {
    struct epoll_event events[32];
    int n = epoll_wait(ep, events, 32, 200);
    if (n < 0) { if (errno == EINTR) continue; break; }
    int64_t now = now_ms();
    for (int i = 0; i < n; i++) {
      int efd = events[i].data.fd;
      if (efd == fd) {
        for (;;) {
          int c = accept(fd, NULL, NULL);
          if (c < 0) break;
          if (nconn >= SPECKL_MAX_CONN) {
            const char *busy = "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 4\r\nConnection: close\r\n\r\nbusy";
            write(c, busy, strlen(busy));
            close(c);
            continue;
          }
          set_nonblock(c);
          memset(&conns[nconn], 0, sizeof conns[nconn]);
          conns[nconn].fd = c;
          conns[nconn].last_ms = now;
          struct epoll_event cev;
          cev.events = EPOLLIN;
          cev.data.fd = c;
          epoll_ctl(ep, EPOLL_CTL_ADD, c, &cev);
          nconn++;
        }
        continue;
      }
      int idx = find_conn(conns, nconn, efd);
      if (idx < 0) continue;
      conns[idx].last_ms = now;
      if (events[i].events & (EPOLLERR | EPOLLHUP)) {
        close_conn(ep, conns, &nconn, idx);
        continue;
      }
      if (conns[idx].out_len > 0) {
        int flushed = flush_conn(&conns[idx]);
        if (flushed != 0) close_conn(ep, conns, &nconn, idx);
        continue;
      }
      if (conns[idx].len >= sizeof(conns[idx].buf)) {
        close_conn(ep, conns, &nconn, idx);
        continue;
      }
      ssize_t r = read(efd, conns[idx].buf + conns[idx].len, sizeof(conns[idx].buf) - conns[idx].len);
      if (r <= 0) {
        if (r < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) continue;
        close_conn(ep, conns, &nconn, idx);
        continue;
      }
      conns[idx].len += (size_t)r;
      if (!request_ready(conns[idx].buf, conns[idx].len) && conns[idx].len < sizeof(conns[idx].buf)) continue;
      int wn = speckl_http_handle(&state, conns[idx].buf, conns[idx].len, conns[idx].out, sizeof conns[idx].out);
      if (wn <= 0) {
        close_conn(ep, conns, &nconn, idx);
        continue;
      }
      conns[idx].out_len = (size_t)wn;
      conns[idx].out_off = 0;
      int flushed = flush_conn(&conns[idx]);
      if (flushed == 1) close_conn(ep, conns, &nconn, idx);
      else if (flushed < 0) close_conn(ep, conns, &nconn, idx);
      else {
        struct epoll_event cev;
        cev.events = EPOLLOUT;
        cev.data.fd = efd;
        epoll_ctl(ep, EPOLL_CTL_MOD, efd, &cev);
      }
    }
    now = now_ms();
    for (int k = nconn - 1; k >= 0; k--) {
      if (now - conns[k].last_ms >= timeout_ms) close_conn(ep, conns, &nconn, k);
    }
  }
  printf("{\"level\":\"info\",\"event\":\"shutdown\"}\n");
  fflush(stdout);
  close(ep);
  close(fd);
  return 0;
}

extern int speckl_http_sim_request(uint32_t action, const int64_t *args, uint32_t nargs, char *out, size_t n);

static int sim_deliver(SpecklState *s, const char *req, uint64_t *delivered) {
  char resp[SPECKL_MAX_RESP];
  speckl_http_handle(s, req, strlen(req), resp, sizeof resp);
  (*delivered)++;
  return speckl_invariant(s);
}

int speckl_http_sim(uint64_t seed, uint64_t runs, uint64_t steps) {
  if (!speckl_http_bound) {
    fprintf(stderr, "http sim: no HTTP binding\n");
    return 2;
  }
  if (speckl_invariant_count() == 0) {
    fprintf(stderr, "http sim: spec has zero invariants\n");
    return 2;
  }
  uint64_t violations = 0, delivered = 0, dropped = 0, retried = 0, duplicated = 0, delayed = 0, reordered = 0;
  uint32_t nact = speckl_action_count();
  for (uint64_t r = 0; r < runs; r++) {
    uint64_t rng = seed + r * 0x9e3779b97f4a7c15ULL;
    SpecklState s;
    speckl_init(&s);
    char trace[8192];
    size_t tlen = 0;
    trace[0] = 0;
    char pend[SPECKL_SIM_PEND][SPECKL_MAX_REQ];
    int npend = 0;
    for (uint64_t k = 0; k < steps; k++) {
      uint32_t act = (uint32_t)(rnd(&rng) % (nact ? nact : 1));
      uint32_t nargs = speckl_action_arity(act);
      int64_t args[SPECKL_MAX_PARAMS];
      memset(args, 0, sizeof args);
      for (uint32_t i = 0; i < nargs; i++) {
        /* String params: pick an interned id in range. */
        args[i] = (int64_t)(rnd(&rng) % 7);
      }
      int drop = (rnd(&rng) % 11) == 0;
      int dup = (rnd(&rng) % 13) == 0;
      int delay = (rnd(&rng) % 17) == 0;
      int timeout = (rnd(&rng) % 19) == 0;
      char req[SPECKL_MAX_REQ];
      if (!speckl_http_sim_request(act, args, nargs, req, sizeof req)) {
        fprintf(stderr, "http sim: cannot build request for action %u seed %llu\n", act, (unsigned long long)(seed + r));
        return 2;
      }
      if (tlen + 64 < sizeof trace) {
        tlen += (size_t)snprintf(trace + tlen, sizeof trace - tlen, "%u ", act);
      }
      if (drop) { dropped++; continue; }
      if (delay && npend < SPECKL_SIM_PEND) {
        memcpy(pend[npend], req, strlen(req) + 1);
        npend++;
        delayed++;
        continue;
      }
      if (npend > 0 && (rnd(&rng) % 2) == 0) {
        int pick = (int)(rnd(&rng) % (uint64_t)npend);
        if (!sim_deliver(&s, pend[pick], &delivered)) {
          printf("{\"seed\":%llu,\"run\":%llu,\"step\":%llu,\"trace\":\"%s\"}\n",
                 (unsigned long long)seed, (unsigned long long)r, (unsigned long long)k, trace);
          violations++;
          goto done;
        }
        memcpy(pend[pick], pend[npend - 1], strlen(pend[npend - 1]) + 1);
        npend--;
        reordered++;
      }
      if (!sim_deliver(&s, req, &delivered)) {
        printf("{\"seed\":%llu,\"run\":%llu,\"step\":%llu,\"trace\":\"%s\"}\n",
               (unsigned long long)seed, (unsigned long long)r, (unsigned long long)k, trace);
        violations++;
        goto done;
      }
      if (dup) {
        duplicated++;
        if (!sim_deliver(&s, req, &delivered)) {
          printf("{\"seed\":%llu,\"run\":%llu,\"step\":%llu,\"trace\":\"%s\"}\n",
                 (unsigned long long)seed, (unsigned long long)r, (unsigned long long)k, trace);
          violations++;
          goto done;
        }
      }
      if (timeout) {
        retried++;
        if (!sim_deliver(&s, req, &delivered)) {
          printf("{\"seed\":%llu,\"run\":%llu,\"step\":%llu,\"trace\":\"%s\"}\n",
                 (unsigned long long)seed, (unsigned long long)r, (unsigned long long)k, trace);
          violations++;
          goto done;
        }
      }
    }
    while (npend > 0) {
      int pick = (int)(rnd(&rng) % (uint64_t)npend);
      if (!sim_deliver(&s, pend[pick], &delivered)) {
        printf("{\"seed\":%llu,\"run\":%llu,\"step\":%llu,\"trace\":\"%s\"}\n",
               (unsigned long long)seed, (unsigned long long)r, (unsigned long long)steps, trace);
        violations++;
        goto done;
      }
      memcpy(pend[pick], pend[npend - 1], strlen(pend[npend - 1]) + 1);
      npend--;
      reordered++;
    }
  }
done:
  printf("{\"spec\":\"%s\",\"seed\":%llu,\"runs\":%llu,\"steps\":%llu,\"delivered\":%llu,\"dropped\":%llu,\"duplicated\":%llu,\"delayed\":%llu,\"reordered\":%llu,\"retried\":%llu,\"violations\":%llu}\n",
         SPECKL_SPEC_NAME, (unsigned long long)seed, (unsigned long long)runs, (unsigned long long)steps,
         (unsigned long long)delivered, (unsigned long long)dropped, (unsigned long long)duplicated,
         (unsigned long long)delayed, (unsigned long long)reordered, (unsigned long long)retried,
         (unsigned long long)violations);
  return violations ? 1 : 0;
}
