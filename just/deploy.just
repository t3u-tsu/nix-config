set positional-arguments
set working-directory := '..'

[private]
default:
    @just --list deploy

# List remote deploy targets allowed over SSH.
list:
    @ysh scripts/deploy/deploy.ysh list

# Build and activate the remote system configuration, making it the boot default.
switch host *args:
    @ysh scripts/deploy/deploy.ysh switch "$@"

# Build and activate the remote system configuration without adding it to the bootloader.
test host *args:
    @ysh scripts/deploy/deploy.ysh test "$@"

# Build the remote system configuration and make it the boot default without activating now.
boot host *args:
    @ysh scripts/deploy/deploy.ysh boot "$@"

# Preview remote system changes without applying (dry run).
dry-activate host *args:
    @ysh scripts/deploy/deploy.ysh dry-activate "$@"

# Build the remote system configuration without activating.
build host *args:
    @ysh scripts/deploy/deploy.ysh build "$@"
