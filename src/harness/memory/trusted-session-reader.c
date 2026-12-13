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

#ifdef __APPLE__
#include <sys/acl.h>
#include <sys/mount.h>
#endif

#define MAX_BYTES (16 * 1024 * 1024)
#define SESSION_LIMIT 500
#define SESSION_NAME_SIZE 49

enum { UNAVAILABLE = 11, MISSING = 12, PENDING_INTENT = 13 };

static int immutable;
static gid_t reader_gid;
static dev_t root_device;

#ifdef __APPLE__
static int no_extended_acl(int fd) {
    errno = 0;
    acl_t acl = acl_get_fd_np(fd, ACL_TYPE_EXTENDED);
    if (!acl) return errno == ENOENT;
    acl_free(acl);
    return 0;
}

static int immutable_profile(const char *arg) {
    if (!*arg || strspn(arg, "0123456789") != strlen(arg) || geteuid() == 0 ||
        getuid() != geteuid() || getgid() != getegid()) return 0;
    char *end;
    errno = 0;
    unsigned long gid = strtoul(arg, &end, 10);
    if (errno || *end || gid != (unsigned long)getegid()) return 0;
    struct stat st;
    struct statfs fs;
    int flags = fcntl(3, F_GETFL);
    if (flags < 0 || (flags & O_ACCMODE) != O_RDONLY || fstat(3, &st) || fstatfs(3, &fs) || strcmp(fs.f_fstypename, "apfs") ||
        !(fs.f_flags & MNT_LOCAL) || (fs.f_flags & MNT_IGNORE_OWNERSHIP)) return 0;
    root_device = st.st_dev;
    reader_gid = (gid_t)gid;
    immutable = 1;
    return 1;
}
#endif

static int immutable_metadata(const struct stat *st, int directory) {
    mode_t mode = directory ? S_IFDIR | 0550 : S_IFREG | 0440;
    return st->st_uid == 0 && st->st_gid == reader_gid && st->st_dev == root_device &&
        st->st_mode == mode && (directory || (st->st_nlink == 1 && st->st_size >= 0 && st->st_size <= MAX_BYTES));
}

static int trusted_stat(int fd, int directory, struct stat *st) {
    if (fstat(fd, st)) return 0;
    if (immutable) {
#ifdef __APPLE__
        return immutable_metadata(st, directory) && no_extended_acl(fd);
#endif
        return 0;
    }
    if (st->st_uid != geteuid() || (st->st_mode & 0022)) return 0;
    if (directory) return S_ISDIR(st->st_mode);
    return S_ISREG(st->st_mode) && st->st_nlink == 1 && st->st_size >= 0 && st->st_size <= MAX_BYTES;
}

#ifdef __APPLE__
static int immutable_ancestry(void) {
    const int flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
    int parent = openat(3, "..", flags);
    if (parent < 0) return 0;
    struct stat st;
    int private = trusted_stat(parent, 1, &st) ? openat(parent, "..", flags) : -1;
    close(parent);
    if (private < 0) return 0;
    int valid = !fstat(private, &st) && st.st_dev == root_device && st.st_uid == geteuid() &&
        st.st_mode == (S_IFDIR | 0700) && no_extended_acl(private);
    close(private);
    return valid;
}
#endif

static int open_beneath(char *part, int directory, int *result, int *parent, char **name) {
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
        if (next < 0) {
            close(dir);
            if (open_error == ENOENT) *result = MISSING;
            return -1;
        }
        struct stat st;
        if (!trusted_stat(next, slash || directory, &st)) { close(next); close(dir); return -1; }
        if (!slash) { *parent = dir; *name = part; return next; }
        close(dir);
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

static int same_stat(const struct stat *a, const struct stat *b) {
#ifdef __APPLE__
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino && a->st_mode == b->st_mode &&
        a->st_uid == b->st_uid && a->st_gid == b->st_gid && a->st_nlink == b->st_nlink && a->st_size == b->st_size &&
        a->st_mtimespec.tv_sec == b->st_mtimespec.tv_sec && a->st_mtimespec.tv_nsec == b->st_mtimespec.tv_nsec &&
        a->st_ctimespec.tv_sec == b->st_ctimespec.tv_sec && a->st_ctimespec.tv_nsec == b->st_ctimespec.tv_nsec;
#else
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino && a->st_mode == b->st_mode &&
        a->st_uid == b->st_uid && a->st_gid == b->st_gid && a->st_nlink == b->st_nlink && a->st_size == b->st_size &&
        a->st_mtim.tv_sec == b->st_mtim.tv_sec && a->st_mtim.tv_nsec == b->st_mtim.tv_nsec &&
        a->st_ctim.tv_sec == b->st_ctim.tv_sec && a->st_ctim.tv_nsec == b->st_ctim.tv_nsec;
#endif
}

/* Capture before emitting, then recheck the opened object and its directory entry. */
static int read_file(int file, int parent, const char *name, const struct stat *selected, const char *session) {
    struct stat before, named, after;
    if (!trusted_stat(file, 0, &before) || (selected && !same_stat(selected, &before)) ||
        fstatat(parent, name, &named, AT_SYMLINK_NOFOLLOW) || !same_stat(&before, &named)) return UNAVAILABLE;
    size_t size = (size_t)before.st_size, total = 0;
    char *buffer = malloc(size ? size : 1);
    if (!buffer) return UNAVAILABLE;
    int result = UNAVAILABLE;
    while (total < size) {
        ssize_t n = read(file, buffer + total, size - total);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) goto done;
        total += (size_t)n;
    }
    if (!trusted_stat(file, 0, &after) || !same_stat(&before, &after) ||
        fstatat(parent, name, &named, AT_SYMLINK_NOFOLLOW) || !same_stat(&before, &named)) goto done;
    if (session) {
        const char length[] = { (char)(size >> 24), (char)(size >> 16), (char)(size >> 8), (char)size };
        if (!write_output(session, 36) || !write_output(length, sizeof length)) goto done;
    }
    if (write_output(buffer, size)) result = 0;
done:
    free(buffer);
    return result;
}

struct candidate {
    struct timespec mtime;
    struct stat observed;
    char name[SESSION_NAME_SIZE + 1];
};

static int compare_candidates(const struct candidate *a, const struct candidate *b) {
    if (a->mtime.tv_sec != b->mtime.tv_sec) return a->mtime.tv_sec > b->mtime.tv_sec ? -1 : 1;
    if (a->mtime.tv_nsec != b->mtime.tv_nsec) return a->mtime.tv_nsec > b->mtime.tv_nsec ? -1 : 1;
    return strcmp(a->name, b->name);
}

/* Max-heap: the least preferred selected session remains at the root. */
static void heap_up(struct candidate *items, size_t pos) {
    while (pos > 0) {
        size_t parent = (pos - 1) / 2;
        if (compare_candidates(&items[pos], &items[parent]) <= 0) break;
        struct candidate tmp = items[pos]; items[pos] = items[parent]; items[parent] = tmp;
        pos = parent;
    }
}
static void heap_down(struct candidate *items, size_t count, size_t pos) {
    for (;;) {
        size_t left = pos * 2 + 1, worst = pos, right = left + 1;
        if (left < count && compare_candidates(&items[left], &items[worst]) > 0) worst = left;
        if (right < count && compare_candidates(&items[right], &items[worst]) > 0) worst = right;
        if (worst == pos) return;
        struct candidate tmp = items[pos]; items[pos] = items[worst]; items[worst] = tmp;
        pos = worst;
    }
}
static int compare_sort(const void *a, const void *b) { return compare_candidates(a, b); }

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

/* A committed first batch contains 1..32 sessions. Inspect every file ACL
 * before binding, without streaming any content to the caller. The host
 * independently compares the inventory and bytes to its validated receipt. */
static int check_publication(int captures) {
    int copy = dup(captures);
    if (copy < 0) return UNAVAILABLE;
    DIR *dir = fdopendir(copy);
    if (!dir) { close(copy); return UNAVAILABLE; }
    int result = UNAVAILABLE;
    int count = 0;
    off_t remaining = 2 * 1024 * 1024;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(dir);
        if (!entry) { if (!errno && count) result = 0; break; }
        const char *name = entry->d_name;
        if (!strcmp(name, ".") || !strcmp(name, "..")) continue;
        struct stat observed, opened, after;
        if (++count > 32 || !session_name(name) ||
            fstatat(captures, name, &observed, AT_SYMLINK_NOFOLLOW) ||
            !immutable_metadata(&observed, 0) || !observed.st_size || observed.st_size > remaining) break;
        int file = openat(captures, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
        if (file < 0) break;
        int valid = trusted_stat(file, 0, &opened) && same_stat(&observed, &opened) &&
            !fstatat(captures, name, &after, AT_SYMLINK_NOFOLLOW) && same_stat(&opened, &after);
        if (close(file) || !valid) break;
        remaining -= opened.st_size;
    }
    return closedir(dir) ? UNAVAILABLE : result;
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
        if (!session_name(entry->d_name)) {
            if (immutable && strcmp(entry->d_name, ".") && strcmp(entry->d_name, "..")) { result = UNAVAILABLE; break; }
            continue;
        }
        struct stat st;
        if (fstatat(dirfd(dir), entry->d_name, &st, AT_SYMLINK_NOFOLLOW)) { result = UNAVAILABLE; break; }
        if (immutable && !immutable_metadata(&st, 0)) { result = UNAVAILABLE; break; }
        if (!S_ISREG(st.st_mode) || st.st_size < 0 || st.st_size > MAX_BYTES) continue;
#ifdef __APPLE__
        struct candidate item = { .mtime = st.st_mtimespec };
#else
        struct candidate item = { .mtime = st.st_mtim };
#endif
        item.observed = st;
        memcpy(item.name, entry->d_name, sizeof item.name);
        if (count < SESSION_LIMIT) {
            candidates[count] = item;
            heap_up(candidates, count++);
        } else if (compare_candidates(&item, &candidates[0]) < 0) {
            candidates[0] = item;
            heap_down(candidates, count, 0);
        }
    }
    qsort(candidates, count, sizeof candidates[0], compare_sort);
    for (size_t i = 0; !result && i < count; ++i) {
        const char *name = candidates[i].name;
        int file = openat(dirfd(dir), name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        if (file < 0) { result = UNAVAILABLE; break; }
        result = read_file(file, dirfd(dir), name, &candidates[i].observed, name + 8);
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
    if (captures < 0) return !immutable && errno == ENOENT ? 0 : UNAVAILABLE;
    struct stat st;
    if (!trusted_stat(captures, 1, &st)) { close(captures); return UNAVAILABLE; }
    struct stat named, after;
    if (fstatat(directory, "captures", &named, AT_SYMLINK_NOFOLLOW) || !same_stat(&st, &named)) { close(captures); return UNAVAILABLE; }
    int held = dup(captures);
    if (held < 0) { close(captures); return UNAVAILABLE; }
    int result = scan_sessions(captures);
    if (!trusted_stat(held, 1, &after) || !same_stat(&st, &after) ||
        fstatat(directory, "captures", &named, AT_SYMLINK_NOFOLLOW) || !same_stat(&st, &named)) result = UNAVAILABLE;
    close(held);
    for (size_t i = 0; i < sizeof intents / sizeof intents[0]; ++i) {
        if (!fstatat(directory, intents[i], &named, AT_SYMLINK_NOFOLLOW) || errno != ENOENT) return UNAVAILABLE;
    }
    return result;
}

int main(int argc, char **argv) {
    struct stat st;
#ifdef __APPLE__
    if (argc == 4 && !immutable_profile(argv[3])) return UNAVAILABLE;
#endif
    if ((argc != 3 && !immutable) || !argv[2][0] || argv[2][0] == '/' || !trusted_stat(3, 1, &st)) return UNAVAILABLE;
#ifdef __APPLE__
    if (immutable && !immutable_ancestry()) return UNAVAILABLE;
#endif
    int publication = immutable && !strcmp(argv[1], "check-publication");
    int check = publication || (immutable && !strcmp(argv[1], "check-tree"));
    int scan = !strcmp(argv[1], "scan");
    if (immutable && !scan && !check) return UNAVAILABLE;
    if (!scan && !check && strcmp(argv[1], "read")) return UNAVAILABLE;
    int directory = scan || check;
    int result;
    char *path = strdup(argv[2]);
    char *verify_path = strdup(argv[2]);
    if (!path || !verify_path) { free(path); free(verify_path); return UNAVAILABLE; }
    int parent = -1;
    char *name = NULL;
    int fd = open_beneath(path, directory, &result, &parent, &name);
    if (fd < 0) { free(path); free(verify_path); return immutable ? UNAVAILABLE : result; }
    struct stat opened, named, after;
    if (!trusted_stat(fd, directory, &opened) || fstatat(parent, name, &named, AT_SYMLINK_NOFOLLOW) || !same_stat(&opened, &named)) result = UNAVAILABLE;
    else if (check) result = publication ? check_publication(fd) : 0;
    else result = scan ? scan_namespace(fd) : read_file(fd, parent, name, &opened, NULL);
    if (result == 0 && (!trusted_stat(fd, directory, &after) || !same_stat(&opened, &after) || fstatat(parent, name, &named, AT_SYMLINK_NOFOLLOW) || !same_stat(&opened, &named))) result = UNAVAILABLE;
    if (result == 0) {
        int verified_parent = -1, verify_result;
        char *verified_name = NULL;
        int verified = open_beneath(verify_path, directory, &verify_result, &verified_parent, &verified_name);
        if (verified < 0) result = UNAVAILABLE;
        else {
            struct stat checked, entry;
            if (!trusted_stat(verified, directory, &checked) || !same_stat(&opened, &checked) ||
                fstatat(verified_parent, verified_name, &entry, AT_SYMLINK_NOFOLLOW) || !same_stat(&opened, &entry)) result = UNAVAILABLE;
            close(verified_parent);
            close(verified);
        }
    }
    if (immutable && (!trusted_stat(3, 1, &after) || !same_stat(&st, &after))) result = UNAVAILABLE;
    close(parent);
    close(fd);
    free(path);
    free(verify_path);
    return result;
}
