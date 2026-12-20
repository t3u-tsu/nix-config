#define _POSIX_C_SOURCE 200809L

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/input.h>
#include <linux/uinput.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <time.h>
#include <unistd.h>

#define DEFAULT_DEVICE_NAME "Wacom Intuos3 6x8 Pad"
#define EVENT_STEP_DELAY_MS 5
#define HOTPLUG_POLL_SEC 2

struct touch_strip {
	int prev_pos;
	int accum;
};

struct hold_state {
	bool space;
	bool shift;
};

static volatile sig_atomic_t stop_requested = 0;

static void handle_signal(int sig) {
	(void)sig;
	stop_requested = 1;
}

static void install_signal_handlers(void) {
	struct sigaction sa;
	memset(&sa, 0, sizeof(sa));
	sa.sa_handler = handle_signal;
	sigaction(SIGINT, &sa, NULL);
	sigaction(SIGTERM, &sa, NULL);
}

static void sleep_ms(long ms) {
	struct timespec ts = {
		.tv_sec = ms / 1000,
		.tv_nsec = (ms % 1000) * 1000000L,
	};
	nanosleep(&ts, NULL);
}

static void emit_event(int fd, uint16_t type, uint16_t code, int32_t value) {
	struct input_event ev;
	memset(&ev, 0, sizeof(ev));
	ev.type = type;
	ev.code = code;
	ev.value = value;

	ssize_t written;
	do {
		written = write(fd, &ev, sizeof(ev));
	} while (written < 0 && errno == EINTR);
}

static void emit_syn(int fd) {
	emit_event(fd, EV_SYN, SYN_REPORT, 0);
}

static void emit_key(int fd, uint16_t code, int32_t value) {
	emit_event(fd, EV_KEY, code, value);
	emit_syn(fd);
}

static void emit_combo(int fd, const uint16_t *mods, size_t mod_count, uint16_t key) {
	for (size_t i = 0; i < mod_count; i++) {
		emit_key(fd, mods[i], 1);
		sleep_ms(EVENT_STEP_DELAY_MS);
	}

	emit_key(fd, key, 1);
	sleep_ms(EVENT_STEP_DELAY_MS);
	emit_key(fd, key, 0);

	for (size_t i = mod_count; i > 0; i--) {
		sleep_ms(EVENT_STEP_DELAY_MS);
		emit_key(fd, mods[i - 1], 0);
	}
}

static void emit_wheel(int fd, int32_t delta, bool with_ctrl) {
	if (with_ctrl) {
		emit_key(fd, KEY_LEFTCTRL, 1);
		sleep_ms(EVENT_STEP_DELAY_MS);
	}

	emit_event(fd, EV_REL, REL_WHEEL, delta);
	emit_syn(fd);

	if (with_ctrl) {
		sleep_ms(EVENT_STEP_DELAY_MS);
		emit_key(fd, KEY_LEFTCTRL, 0);
	}
}

static void release_held_keys(int uinput_fd, struct hold_state *held) {
	if (held->space) {
		emit_key(uinput_fd, KEY_SPACE, 0);
		held->space = false;
	}
	if (held->shift) {
		emit_key(uinput_fd, KEY_LEFTSHIFT, 0);
		held->shift = false;
	}
}

static void reset_strip(struct touch_strip *strip) {
	strip->prev_pos = -1;
	strip->accum = 0;
}

static void handle_strip(int uinput_fd, struct touch_strip *strip, int32_t value, bool with_ctrl) {
	if (value <= 0) {
		reset_strip(strip);
		return;
	}

	/* Intuos3 strips report a 13-bit sensor bitmask (bit 0 = top, bit 12 = bottom).
	 * Averaging lowest and highest set bits gives a 0..24 half-step position. */
	unsigned int mask = (unsigned int)value;
	int pos = __builtin_ctz(mask) + (31 - __builtin_clz(mask));

	if (strip->prev_pos >= 0) {
		strip->accum += pos - strip->prev_pos;

		while (strip->accum <= -2) {
			emit_wheel(uinput_fd, 1, with_ctrl);
			strip->accum += 2;
		}
		while (strip->accum >= 2) {
			emit_wheel(uinput_fd, -1, with_ctrl);
			strip->accum -= 2;
		}
	}

	strip->prev_pos = pos;
}

static void handle_key(int uinput_fd, struct hold_state *held, uint16_t code, int32_t value) {
	if (value != 0 && value != 1) {
		return;
	}

	if (code == BTN_2) {
		held->space = (value == 1);
		emit_key(uinput_fd, KEY_SPACE, value);
		return;
	}
	if (code == BTN_3) {
		held->shift = (value == 1);
		emit_key(uinput_fd, KEY_LEFTSHIFT, value);
		return;
	}

	if (value != 1) {
		return;
	}

	static const uint16_t ctrl[] = { KEY_LEFTCTRL };
	static const uint16_t super[] = { KEY_LEFTMETA };
	static const uint16_t super_alt[] = { KEY_LEFTMETA, KEY_LEFTALT };

	switch (code) {
	case BTN_0:
		emit_combo(uinput_fd, ctrl, 1, KEY_Z);
		break;
	case BTN_1:
		emit_combo(uinput_fd, ctrl, 1, KEY_Y);
		break;
	case BTN_4:
		emit_combo(uinput_fd, super_alt, 2, KEY_T);
		break;
	case BTN_5:
		emit_combo(uinput_fd, super, 1, KEY_T);
		break;
	case BTN_7:
		emit_combo(uinput_fd, ctrl, 1, KEY_S);
		break;
	default:
		break;
	}
}

static int create_uinput_device(void) {
	int fd = open("/dev/uinput", O_WRONLY | O_NONBLOCK | O_CLOEXEC);
	if (fd < 0) {
		perror("open /dev/uinput");
		return -1;
	}

	if (ioctl(fd, UI_SET_EVBIT, EV_KEY) < 0 || ioctl(fd, UI_SET_EVBIT, EV_REL) < 0) {
		perror("ioctl UI_SET_EVBIT");
		close(fd);
		return -1;
	}

	/* Register standard keyboard range so udev classifies this virtual device as
	 * ID_INPUT_KEYBOARD=1 (needed for multi-modifier combos like Super+Alt+T). */
	for (int k = KEY_ESC; k <= KEY_F12; k++) {
		if (ioctl(fd, UI_SET_KEYBIT, k) < 0) {
			perror("ioctl UI_SET_KEYBIT");
			close(fd);
			return -1;
		}
	}

	/* libinput requires at least one pointer button alongside REL_WHEEL
	 * to classify the virtual device as a pointer capable of wheel scrolling. */
	static const int extra_keys[] = {
		KEY_LEFTMETA,
		BTN_LEFT,
	};

	for (size_t i = 0; i < sizeof(extra_keys) / sizeof(extra_keys[0]); i++) {
		if (ioctl(fd, UI_SET_KEYBIT, extra_keys[i]) < 0) {
			perror("ioctl UI_SET_KEYBIT");
			close(fd);
			return -1;
		}
	}

	if (ioctl(fd, UI_SET_RELBIT, REL_WHEEL) < 0) {
		perror("ioctl UI_SET_RELBIT");
		close(fd);
		return -1;
	}

	struct uinput_setup usetup;
	memset(&usetup, 0, sizeof(usetup));
	usetup.id.bustype = BUS_VIRTUAL;
	snprintf(usetup.name, sizeof(usetup.name), "intuos3-pad-remap");

	if (ioctl(fd, UI_DEV_SETUP, &usetup) < 0 || ioctl(fd, UI_DEV_CREATE) < 0) {
		perror("ioctl UI_DEV_CREATE");
		close(fd);
		return -1;
	}

	return fd;
}

static int open_target_device(const char *target_name) {
	DIR *dir = opendir("/dev/input");
	if (!dir) {
		return -1;
	}

	struct dirent *entry;
	while ((entry = readdir(dir)) != NULL) {
		if (strncmp(entry->d_name, "event", 5) != 0) {
			continue;
		}

		char path[300];
		int len = snprintf(path, sizeof(path), "/dev/input/%s", entry->d_name);
		if (len < 0 || (size_t)len >= sizeof(path)) {
			continue;
		}

		int fd = open(path, O_RDONLY | O_CLOEXEC);
		if (fd < 0) {
			continue;
		}

		char name[256];
		memset(name, 0, sizeof(name));
		if (ioctl(fd, EVIOCGNAME(sizeof(name) - 1), name) >= 0 &&
		    strcmp(name, target_name) == 0) {
			closedir(dir);
			return fd;
		}

		close(fd);
	}

	closedir(dir);
	return -1;
}

static void process_device(int ev_fd, int uinput_fd) {
	struct hold_state held = { .space = false, .shift = false };
	struct touch_strip left_strip;
	struct touch_strip right_strip;
	reset_strip(&left_strip);
	reset_strip(&right_strip);

	while (!stop_requested) {
		struct input_event ev;
		ssize_t n = read(ev_fd, &ev, sizeof(ev));
		if (n < 0) {
			if (errno == EINTR) {
				continue;
			}
			break;
		}
		if (n != (ssize_t)sizeof(ev)) {
			break;
		}

		if (ev.type == EV_KEY) {
			handle_key(uinput_fd, &held, ev.code, ev.value);
		} else if (ev.type == EV_ABS) {
			if (ev.code == ABS_RX) {
				handle_strip(uinput_fd, &left_strip, ev.value, true);
			} else if (ev.code == ABS_RY) {
				handle_strip(uinput_fd, &right_strip, ev.value, false);
			}
		}
	}

	release_held_keys(uinput_fd, &held);
}

int main(int argc, char **argv) {
	const char *target_name = argc > 1 ? argv[1] : DEFAULT_DEVICE_NAME;

	install_signal_handlers();

	int uinput_fd = create_uinput_device();
	if (uinput_fd < 0) {
		return EXIT_FAILURE;
	}

	while (!stop_requested) {
		int ev_fd = open_target_device(target_name);
		if (ev_fd < 0) {
			sleep_ms(HOTPLUG_POLL_SEC * 1000L);
			continue;
		}

		if (ioctl(ev_fd, EVIOCGRAB, 1) < 0) {
			perror("ioctl EVIOCGRAB");
			close(ev_fd);
			sleep_ms(HOTPLUG_POLL_SEC * 1000L);
			continue;
		}

		process_device(ev_fd, uinput_fd);

		ioctl(ev_fd, EVIOCGRAB, 0);
		close(ev_fd);

		if (!stop_requested) {
			sleep_ms(HOTPLUG_POLL_SEC * 1000L);
		}
	}

	ioctl(uinput_fd, UI_DEV_DESTROY);
	close(uinput_fd);
	return EXIT_SUCCESS;
}
