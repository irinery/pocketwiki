/* FD 3 is an already-authorized root supplied by the host. This helper assumes
 * the host excludes untrusted mutation of the root and all descendants. */
#define _DARWIN_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#include <sys/types.h>
#include <sys/stat.h>
#include <dirent.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <stdlib.h>
#include <string.h>

#define MAX_BYTES (16 * 1024 * 1024)
#define UNKNOWN_SIZE (MAX_BYTES + 1)
#define SESSION_LIMIT 500
#define SESSION_NAME_SIZE 49

enum { UNAVAILABLE = 11, MISSING = 12, PENDING_INTENT = 13 };

static int trusted_stat(int fd, int directory, struct stat *st) {
    if (fstat(fd, st) || st->st_uid != geteuid() || (st->st_mode & 0022)) return 0;
    if (directory) return S_ISDIR(st->st_mode);
    return S_ISREG(st->st_mode) && st->st_nlink == 1 && st->st_size >= 0 && st->st_size <= MAX_BYTES;
}

static int open_beneath(char *part, int directory, int *result) {
    int dir = dup(3);
    *result = UNAVAILABLE;
    for (;;) {
        if (dir < 0) return -1;
        char *slash = strchr(part, '/');
        if (slash) *slash = '\0';
        if (!*part || !strcmp(part, ".") || !strcmp(part, "..")) { close(dir); return -1; }
        int flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
        if (slash || directory) flags |= O_DIRECTORY;
        int next = openat(dir, part, flags);
        int open_error = errno;
        close(dir);
        if (next < 0) {
            if (open_error == ENOENT) *result = MISSING;
            return -1;
        }
        struct stat st;
        if (!trusted_stat(next, slash || directory, &st)) { close(next); return -1; }
        if (!slash) return next;
        dir = next;
        part = slash + 1;
    }
}

static int write_output(const char *buffer, size_t size) {
    while (size > 0) {
        ssize_t written = write(STDOUT_FILENO, buffer, size);
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) return 0;
        buffer += written;
        size -= (size_t)written;
    }
    return 1;
}

static int read_file(int file, size_t expected) {
    size_t total = 0;
    char buffer[16384];
    for (;;) {
        ssize_t n = read(file, buffer, sizeof buffer);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) return UNAVAILABLE;
        if (!n) return total == expected || expected == UNKNOWN_SIZE ? 0 : UNAVAILABLE;
        total += (size_t)n;
        if (total > MAX_BYTES || total > expected || !write_output(buffer, (size_t)n)) return UNAVAILABLE;
    }
}

struct candidate {
    struct timespec mtime;
    char name[SESSION_NAME_SIZE + 1];
};

static int compare_candidates(const struct candidate *a, const struct candidate *b) {
    if (a->mtime.tv_sec != b->mtime.tv_sec) return a->mtime.tv_sec > b->mtime.tv_sec ? -1 : 1;
    if (a->mtime.tv_nsec != b->mtime.tv_nsec) return a->mtime.tv_nsec > b->mtime.tv_nsec ? -1 : 1;
    return strcmp(a->name, b->name);
}

static int session_name(const char *name) {
    if (strlen(name) != SESSION_NAME_SIZE || strncmp(name, "session-", 8) || strcmp(name + 44, ".json")) return 0;
    const char *id = name + 8;
    for (int i = 0; i < 36; ++i) {
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (id[i] != '-') return 0;
        } else if (!strchr("0123456789abcdef", id[i])) {
            return 0;
        }
    }
    return strchr("12345678", id[14]) && strchr("89ab", id[19]);
}

static int scan_sessions(int captures) {
    DIR *dir = fdopendir(captures);
    if (!dir) { close(captures); return UNAVAILABLE; }
    struct candidate candidates[SESSION_LIMIT];
    size_t count = 0;
    int result = 0;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(dir);
        if (!entry) { if (errno) result = UNAVAILABLE; break; }
        if (!session_name(entry->d_name)) continue;
        struct stat st;
        if (fstatat(dirfd(dir), entry->d_name, &st, AT_SYMLINK_NOFOLLOW)) { result = UNAVAILABLE; break; }
        if (!S_ISREG(st.st_mode) || st.st_size < 0 || st.st_size > MAX_BYTES) continue;
#ifdef __APPLE__
        struct candidate item = { .mtime = st.st_mtimespec };
#else
        struct candidate item = { .mtime = st.st_mtim };
#endif
        memcpy(item.name, entry->d_name, sizeof item.name);
        size_t pos = count < SESSION_LIMIT ? count : SESSION_LIMIT - 1;
        if (count == SESSION_LIMIT && compare_candidates(&item, &candidates[pos]) >= 0) continue;
        while (pos > 0 && compare_candidates(&item, &candidates[pos - 1]) < 0) {
            candidates[pos] = candidates[pos - 1];
            --pos;
        }
        candidates[pos] = item;
        if (count < SESSION_LIMIT) ++count;
    }
    for (size_t i = 0; !result && i < count; ++i) {
        const char *name = candidates[i].name;
        int file = openat(dirfd(dir), name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        if (file < 0) { result = UNAVAILABLE; break; }
        struct stat st;
        if (!trusted_stat(file, 0, &st)) {
            close(file);
            result = UNAVAILABLE;
            break;
        }
        size_t size = (size_t)st.st_size;
        /* Each frame contains the session UUID, a big-endian byte count and the file bytes. */
        const char length[] = { (char)(size >> 24), (char)(size >> 16), (char)(size >> 8), (char)size };
        if (!write_output(name + 8, 36) || !write_output(length, sizeof length)) result = UNAVAILABLE;
        else result = read_file(file, size);
        close(file);
    }
    closedir(dir);
    return result;
}

static int scan_namespace(int directory) {
    const char *intents[] = { ".capture-intent.json", ".note-intent.json", ".import-intent.json" };
    for (size_t i = 0; i < sizeof intents / sizeof intents[0]; ++i) {
        struct stat st;
        if (!fstatat(directory, intents[i], &st, AT_SYMLINK_NOFOLLOW)) return PENDING_INTENT;
        if (errno != ENOENT) return UNAVAILABLE;
    }
    int captures = openat(directory, "captures", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK);
    if (captures < 0) return errno == ENOENT ? 0 : UNAVAILABLE;
    struct stat st;
    if (!trusted_stat(captures, 1, &st)) { close(captures); return UNAVAILABLE; }
    return scan_sessions(captures);
}

int main(int argc, char **argv) {
    struct stat st;
    if (argc != 3 || !argv[2][0] || argv[2][0] == '/' || !trusted_stat(3, 1, &st)) return UNAVAILABLE;
    int scan = !strcmp(argv[1], "scan");
    if (!scan && strcmp(argv[1], "read")) return UNAVAILABLE;
    int result;
    int fd = open_beneath(argv[2], scan, &result);
    if (fd < 0) return result;
    result = scan ? scan_namespace(fd) : read_file(fd, UNKNOWN_SIZE);
    close(fd);
    return result;
}
