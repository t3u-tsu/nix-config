set positional-arguments
set working-directory := '..'

[private]
default:
    @just --list qa

# Check flake outputs without building.
check:
    nix flake check --no-build

# Run all pre-commit hooks across the repository.
lint:
    pre-commit run --all-files

# Format Nix files with treefmt (formats all Nix files in the tree when no argument is given).
fmt *files:
    treefmt "$@"

# Run YSH skill verification and script unit tests.
ysh-test:
    ysh home/desktop/dev-tools/ai-tools/skills/ysh/scripts/verify.ysh
    ysh scripts/tests/ysh-scripts-test.ysh
