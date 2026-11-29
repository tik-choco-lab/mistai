set windows-shell := ["powershell.exe", "-NoLogo", "-NoProfile", "-Command"]

npm := if os() == "windows" { "npm.cmd" } else { "npm" }
npx := if os() == "windows" { "npx.cmd" } else { "npx" }

# List recipes
default:
    @just --list

# Install dependencies
setup:
    {{npm}} ci

# Build the package
build:
    {{npm}} run build

# Run tests
test:
    {{npm}} test

# Type-check, test, and build
check:
    {{npx}} tsc --noEmit
    {{npm}} test
    {{npm}} run build

# Prepare a release: status | beta [minor|patch|major] | stable [--push]
publish *args:
    node scripts/publish.mjs {{args}}
