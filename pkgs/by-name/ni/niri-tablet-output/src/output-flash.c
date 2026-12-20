#define _GNU_SOURCE

#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

#include <wayland-client.h>

#include "wlr-layer-shell-unstable-v1-client-protocol.h"

enum {
	DEFAULT_RED = 0xff,
	DEFAULT_GREEN = 0xc7,
	DEFAULT_BLUE = 0x99,
	BORDER_PX = 6,
	HOLD_NS = 120000000L,
	FADE_STEPS = 18,
	FRAME_NS = 16000000L,
	MAX_SURFACE_DIM = 16384,
};

static const double PEAK_ALPHA = 0.92;

struct rgb {
	uint8_t r;
	uint8_t g;
	uint8_t b;
};

struct output_entry {
	struct wl_output *wl_output;
	char *name;
	struct output_entry *next;
};

struct app_state {
	struct wl_compositor *compositor;
	struct wl_shm *shm;
	struct zwlr_layer_shell_v1 *layer_shell;
	struct output_entry *outputs;

	uint32_t width;
	uint32_t height;
	bool configured;
	bool closed;
};

static uint32_t min_u32(uint32_t a, uint32_t b) {
	return a < b ? a : b;
}

static int hex_nibble(char c) {
	if (c >= '0' && c <= '9') {
		return c - '0';
	}
	if (c >= 'a' && c <= 'f') {
		return 10 + (c - 'a');
	}
	if (c >= 'A' && c <= 'F') {
		return 10 + (c - 'A');
	}
	return -1;
}

static bool parse_hex_color(const char *spec, struct rgb *out) {
	if (spec == NULL || spec[0] != '#' || strlen(spec) != 7) {
		return false;
	}
	int nibbles[6];
	for (int i = 0; i < 6; i++) {
		nibbles[i] = hex_nibble(spec[1 + i]);
		if (nibbles[i] < 0) {
			return false;
		}
	}
	out->r = (uint8_t)((nibbles[0] << 4) | nibbles[1]);
	out->g = (uint8_t)((nibbles[2] << 4) | nibbles[3]);
	out->b = (uint8_t)((nibbles[4] << 4) | nibbles[5]);
	return true;
}

static uint32_t premul_argb8888(struct rgb color, double alpha) {
	if (alpha <= 0.0) {
		return 0;
	}
	if (alpha > 1.0) {
		alpha = 1.0;
	}
	uint32_t a = (uint32_t)(alpha * 255.0 + 0.5);
	uint32_t r = (uint32_t)(color.r * alpha + 0.5);
	uint32_t g = (uint32_t)(color.g * alpha + 0.5);
	uint32_t b = (uint32_t)(color.b * alpha + 0.5);
	return (a << 24) | (r << 16) | (g << 8) | b;
}

static void draw_border(uint32_t *pixels, uint32_t width, uint32_t height, uint32_t argb) {
	uint32_t border_x = min_u32(width, BORDER_PX);
	uint32_t border_y = min_u32(height, BORDER_PX);

	for (uint32_t y = 0; y < border_y; y++) {
		uint32_t *row = pixels + (size_t)y * width;
		for (uint32_t x = 0; x < width; x++) {
			row[x] = argb;
		}
	}
	for (uint32_t y = height - border_y; y < height; y++) {
		uint32_t *row = pixels + (size_t)y * width;
		for (uint32_t x = 0; x < width; x++) {
			row[x] = argb;
		}
	}
	for (uint32_t y = border_y; y + border_y < height; y++) {
		uint32_t *row = pixels + (size_t)y * width;
		for (uint32_t x = 0; x < border_x; x++) {
			row[x] = argb;
		}
		for (uint32_t x = width - border_x; x < width; x++) {
			row[x] = argb;
		}
	}
}

static void sleep_ns(long ns) {
	struct timespec req = {
		.tv_sec = ns / 1000000000L,
		.tv_nsec = ns % 1000000000L,
	};
	struct timespec rem = { 0 };
	while (nanosleep(&req, &rem) == -1 && errno == EINTR) {
		req = rem;
	}
}

static void present_frame(
	struct wl_surface *surface,
	struct wl_buffer *buffer,
	struct wl_display *display,
	uint32_t width,
	uint32_t height
) {
	wl_surface_attach(surface, buffer, 0, 0);
	wl_surface_damage_buffer(surface, 0, 0, (int32_t)width, (int32_t)height);
	wl_surface_commit(surface);
	wl_display_flush(display);
}

static void output_geometry(
	void *data,
	struct wl_output *wl_output,
	int32_t x,
	int32_t y,
	int32_t physical_width,
	int32_t physical_height,
	int32_t subpixel,
	const char *make,
	const char *model,
	int32_t transform
) {
	(void)data;
	(void)wl_output;
	(void)x;
	(void)y;
	(void)physical_width;
	(void)physical_height;
	(void)subpixel;
	(void)make;
	(void)model;
	(void)transform;
}

static void output_mode(
	void *data,
	struct wl_output *wl_output,
	uint32_t flags,
	int32_t width,
	int32_t height,
	int32_t refresh
) {
	(void)data;
	(void)wl_output;
	(void)flags;
	(void)width;
	(void)height;
	(void)refresh;
}

static void output_done(void *data, struct wl_output *wl_output) {
	(void)data;
	(void)wl_output;
}

static void output_scale(void *data, struct wl_output *wl_output, int32_t factor) {
	(void)data;
	(void)wl_output;
	(void)factor;
}

static void output_name(void *data, struct wl_output *wl_output, const char *name) {
	(void)wl_output;
	struct output_entry *entry = data;
	free(entry->name);
	entry->name = strdup(name);
}

static void output_description(
	void *data,
	struct wl_output *wl_output,
	const char *description
) {
	(void)data;
	(void)wl_output;
	(void)description;
}

static const struct wl_output_listener output_listener = {
	.geometry = output_geometry,
	.mode = output_mode,
	.done = output_done,
	.scale = output_scale,
	.name = output_name,
	.description = output_description,
};

static void registry_global(
	void *data,
	struct wl_registry *registry,
	uint32_t name,
	const char *interface,
	uint32_t version
) {
	struct app_state *state = data;

	if (strcmp(interface, wl_compositor_interface.name) == 0) {
		state->compositor = wl_registry_bind(
			registry, name, &wl_compositor_interface, min_u32(version, 4)
		);
	} else if (strcmp(interface, wl_shm_interface.name) == 0) {
		state->shm = wl_registry_bind(registry, name, &wl_shm_interface, 1);
	} else if (strcmp(interface, zwlr_layer_shell_v1_interface.name) == 0) {
		state->layer_shell = wl_registry_bind(
			registry, name, &zwlr_layer_shell_v1_interface, min_u32(version, 4)
		);
	} else if (strcmp(interface, wl_output_interface.name) == 0) {
		struct output_entry *entry = calloc(1, sizeof(*entry));
		if (entry == NULL) {
			return;
		}
		entry->wl_output = wl_registry_bind(
			registry, name, &wl_output_interface, min_u32(version, 4)
		);
		wl_output_add_listener(entry->wl_output, &output_listener, entry);
		entry->next = state->outputs;
		state->outputs = entry;
	}
}

static void registry_global_remove(void *data, struct wl_registry *registry, uint32_t name) {
	(void)data;
	(void)registry;
	(void)name;
}

static const struct wl_registry_listener registry_listener = {
	.global = registry_global,
	.global_remove = registry_global_remove,
};

static void layer_surface_configure(
	void *data,
	struct zwlr_layer_surface_v1 *layer_surface,
	uint32_t serial,
	uint32_t width,
	uint32_t height
) {
	struct app_state *state = data;
	zwlr_layer_surface_v1_ack_configure(layer_surface, serial);
	state->width = width;
	state->height = height;
	state->configured = true;
}

static void layer_surface_closed(void *data, struct zwlr_layer_surface_v1 *layer_surface) {
	(void)layer_surface;
	struct app_state *state = data;
	state->closed = true;
}

static const struct zwlr_layer_surface_v1_listener layer_surface_listener = {
	.configure = layer_surface_configure,
	.closed = layer_surface_closed,
};

static struct wl_output *find_output(struct output_entry *outputs, const char *target_name) {
	for (struct output_entry *entry = outputs; entry != NULL; entry = entry->next) {
		if (entry->name != NULL && strcmp(entry->name, target_name) == 0) {
			return entry->wl_output;
		}
	}
	return NULL;
}

static void destroy_outputs(struct output_entry *outputs) {
	while (outputs != NULL) {
		struct output_entry *next = outputs->next;
		if (outputs->wl_output != NULL) {
			wl_output_destroy(outputs->wl_output);
		}
		free(outputs->name);
		free(outputs);
		outputs = next;
	}
}

int main(int argc, char **argv) {
	if (argc < 2 || argv[1][0] == '\0') {
		return 1;
	}

	const char *target_name = argv[1];
	struct rgb color = { DEFAULT_RED, DEFAULT_GREEN, DEFAULT_BLUE };
	if (argc >= 3) {
		parse_hex_color(argv[2], &color);
	}

	struct wl_display *display = wl_display_connect(NULL);
	if (display == NULL) {
		return 1;
	}

	struct app_state state = { 0 };
	struct wl_registry *registry = wl_display_get_registry(display);
	wl_registry_add_listener(registry, &registry_listener, &state);

	// First roundtrip binds globals; second receives wl_output.name events.
	wl_display_roundtrip(display);
	wl_display_roundtrip(display);

	int exit_code = 0;
	struct wl_surface *surface = NULL;
	struct zwlr_layer_surface_v1 *layer_surface = NULL;
	struct wl_buffer *buffer = NULL;
	uint32_t *pixels = MAP_FAILED;
	size_t buffer_size = 0;

	if (state.compositor == NULL || state.shm == NULL || state.layer_shell == NULL) {
		exit_code = 1;
		goto cleanup;
	}

	struct wl_output *target_output = find_output(state.outputs, target_name);
	if (target_output == NULL) {
		goto cleanup;
	}

	surface = wl_compositor_create_surface(state.compositor);
	if (surface == NULL) {
		exit_code = 1;
		goto cleanup;
	}

	// Empty input region keeps pointer and pen input passing through without stealing focus.
	struct wl_region *empty_region = wl_compositor_create_region(state.compositor);
	wl_surface_set_input_region(surface, empty_region);
	wl_region_destroy(empty_region);

	layer_surface = zwlr_layer_shell_v1_get_layer_surface(
		state.layer_shell,
		surface,
		target_output,
		ZWLR_LAYER_SHELL_V1_LAYER_OVERLAY,
		"tablet-output-flash"
	);
	if (layer_surface == NULL) {
		exit_code = 1;
		goto cleanup;
	}

	zwlr_layer_surface_v1_set_anchor(
		layer_surface,
		ZWLR_LAYER_SURFACE_V1_ANCHOR_TOP
			| ZWLR_LAYER_SURFACE_V1_ANCHOR_BOTTOM
			| ZWLR_LAYER_SURFACE_V1_ANCHOR_LEFT
			| ZWLR_LAYER_SURFACE_V1_ANCHOR_RIGHT
	);
	zwlr_layer_surface_v1_set_exclusive_zone(layer_surface, -1);
	zwlr_layer_surface_v1_set_keyboard_interactivity(
		layer_surface, ZWLR_LAYER_SURFACE_V1_KEYBOARD_INTERACTIVITY_NONE
	);
	zwlr_layer_surface_v1_add_listener(layer_surface, &layer_surface_listener, &state);
	wl_surface_commit(surface);

	while (!state.configured && !state.closed && wl_display_dispatch(display) != -1) {
	}
	if (state.closed || state.width == 0 || state.height == 0 || state.width > MAX_SURFACE_DIM
	    || state.height > MAX_SURFACE_DIM) {
		goto cleanup;
	}

	size_t stride = (size_t)state.width * 4;
	buffer_size = stride * state.height;

	int fd = memfd_create("niri-output-flash", MFD_CLOEXEC);
	if (fd < 0) {
		exit_code = 1;
		goto cleanup;
	}
	if (ftruncate(fd, (off_t)buffer_size) != 0) {
		close(fd);
		exit_code = 1;
		goto cleanup;
	}

	pixels = mmap(NULL, buffer_size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	if (pixels == MAP_FAILED) {
		close(fd);
		exit_code = 1;
		goto cleanup;
	}

	struct wl_shm_pool *pool = wl_shm_create_pool(state.shm, fd, (int32_t)buffer_size);
	close(fd);
	if (pool == NULL) {
		exit_code = 1;
		goto cleanup;
	}

	buffer = wl_shm_pool_create_buffer(
		pool,
		0,
		(int32_t)state.width,
		(int32_t)state.height,
		(int32_t)stride,
		WL_SHM_FORMAT_ARGB8888
	);
	wl_shm_pool_destroy(pool);
	if (buffer == NULL) {
		exit_code = 1;
		goto cleanup;
	}

	draw_border(pixels, state.width, state.height, premul_argb8888(color, PEAK_ALPHA));
	present_frame(surface, buffer, display, state.width, state.height);
	sleep_ns(HOLD_NS);

	for (int step = 1; step <= FADE_STEPS; step++) {
		double alpha = PEAK_ALPHA * (1.0 - (double)step / (double)FADE_STEPS);
		draw_border(pixels, state.width, state.height, premul_argb8888(color, alpha));
		present_frame(surface, buffer, display, state.width, state.height);
		sleep_ns(FRAME_NS);
	}

cleanup:
	if (buffer != NULL) {
		wl_buffer_destroy(buffer);
	}
	if (pixels != MAP_FAILED) {
		munmap(pixels, buffer_size);
	}
	if (layer_surface != NULL) {
		zwlr_layer_surface_v1_destroy(layer_surface);
	}
	if (surface != NULL) {
		wl_surface_destroy(surface);
	}
	wl_display_flush(display);
	destroy_outputs(state.outputs);
	if (state.layer_shell != NULL) {
		zwlr_layer_shell_v1_destroy(state.layer_shell);
	}
	if (state.shm != NULL) {
		wl_shm_destroy(state.shm);
	}
	if (state.compositor != NULL) {
		wl_compositor_destroy(state.compositor);
	}
	wl_registry_destroy(registry);
	wl_display_disconnect(display);
	return exit_code;
}
