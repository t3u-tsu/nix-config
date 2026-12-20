CC ?= cc
CFLAGS ?= -O2
PKG_CONFIG ?= pkg-config
WAYLAND_SCANNER ?= wayland-scanner
WAYLAND_PROTOCOLS_DIR ?= $(shell $(PKG_CONFIG) --variable=pkgdatadir wayland-protocols)
WLR_PROTOCOLS_DIR ?= $(shell $(PKG_CONFIG) --variable=pkgdatadir wlr-protocols)
PREFIX ?= /usr/local
BINDIR ?= $(PREFIX)/bin

XDG_SHELL_XML = $(WAYLAND_PROTOCOLS_DIR)/stable/xdg-shell/xdg-shell.xml
LAYER_SHELL_XML = $(WLR_PROTOCOLS_DIR)/unstable/wlr-layer-shell-unstable-v1.xml

PROTO_GEN = \
	xdg-shell-client-protocol.h \
	xdg-shell-protocol.c \
	wlr-layer-shell-unstable-v1-client-protocol.h \
	wlr-layer-shell-unstable-v1-protocol.c

.PHONY: all install clean

all: niri-output-flash

xdg-shell-client-protocol.h: $(XDG_SHELL_XML)
	$(WAYLAND_SCANNER) client-header $< $@

xdg-shell-protocol.c: $(XDG_SHELL_XML)
	$(WAYLAND_SCANNER) private-code $< $@

wlr-layer-shell-unstable-v1-client-protocol.h: $(LAYER_SHELL_XML)
	$(WAYLAND_SCANNER) client-header $< $@

wlr-layer-shell-unstable-v1-protocol.c: $(LAYER_SHELL_XML)
	$(WAYLAND_SCANNER) private-code $< $@

niri-output-flash: output-flash.c xdg-shell-client-protocol.h xdg-shell-protocol.c wlr-layer-shell-unstable-v1-client-protocol.h wlr-layer-shell-unstable-v1-protocol.c
	$(CC) -std=c11 $(CPPFLAGS) $(CFLAGS) -Wall -Wextra -I. $(LDFLAGS) output-flash.c xdg-shell-protocol.c wlr-layer-shell-unstable-v1-protocol.c $(shell $(PKG_CONFIG) --cflags --libs wayland-client) -o $@

install: all
	install -d "$(DESTDIR)$(BINDIR)"
	install -m 0755 niri-output-flash "$(DESTDIR)$(BINDIR)/niri-output-flash"
	install -m 0755 tablet-output.ysh "$(DESTDIR)$(BINDIR)/niri-tablet-output"

clean:
	rm -f niri-output-flash $(PROTO_GEN)
