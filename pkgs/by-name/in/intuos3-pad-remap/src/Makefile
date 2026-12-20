CC ?= cc
CFLAGS ?= -O2
PREFIX ?= /usr/local
BINDIR ?= $(PREFIX)/bin

.PHONY: all install clean

all: intuos3-pad-remap

intuos3-pad-remap: intuos3-pad-remap.c
	$(CC) -std=c11 $(CPPFLAGS) $(CFLAGS) -Wall -Wextra $(LDFLAGS) intuos3-pad-remap.c -o $@

install: all
	install -d "$(DESTDIR)$(BINDIR)"
	install -m 0755 intuos3-pad-remap "$(DESTDIR)$(BINDIR)/intuos3-pad-remap"

clean:
	rm -f intuos3-pad-remap
