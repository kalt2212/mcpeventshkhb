# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/) (currently 0.x, so minor versions may
still change behaviour).

## [Unreleased]

### Security

- Control role operates everyday device types only from an allowlist; locks,
  garage doors, alarms, doors, windows and valves require the `security` role.
  Unknown service types fail closed and non-scalar values are rejected.
- Webhook callbacks may reach only allowlisted hosts; `--public-host` is refused
  without one.
- The `node:22-alpine` base image is pinned to its digest.
- Unexpected bridge errors return a fixed message to the agent and log the detail
  server-side.
- Plain-HTTP shared server on a non-loopback address is refused unless
  `--allow-plain-http` is set.

### Documentation

- Docker section documents `--env-file` and `HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP`.

## [0.1.3] - 2026-11-29

- The release workflow can publish to npm through trusted publishing, without
  storing a token.

## [0.1.2] - 2026-11-29

- README wording on cloud agents, and more test coverage.

## [0.1.1] - 2026-11-29

- The README shipped in the package explains how to install it from npm.

## [0.1.0] - 2026-11-29

- First release: wakes AI agents through Homebridge with MCP Events, watches that
  survive restarts, and multi-agent roles.
