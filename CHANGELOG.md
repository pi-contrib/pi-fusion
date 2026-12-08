# Changelog

## [0.3.0](https://github.com/pi-contrib/pi-fusion/compare/v0.2.3...v0.3.0) (2026-12-08)


### ⚠ BREAKING CHANGES

* Fusion configuration is now read exclusively from the "fusion" key in Pi's settings.json (~/.pi/agent/settings.json and trusted .pi/settings.json). Standalone fusion.json files and PI_FUSION_CONFIG are no longer read.

### Features

* move config to Pi settings.json and fix review, evidence, and lifecycle bugs ([1fc426c](https://github.com/pi-contrib/pi-fusion/commit/1fc426c95829eb2509b7b41de3a6c158da46d05c))


### Bug Fixes

* close reviewer secret leaks and harden review lifecycle ([0d060d8](https://github.com/pi-contrib/pi-fusion/commit/0d060d8311272e40642e38dca3c37a9df23c452f))
* **router:** correct cascade tier to fast instead of discarding the route ([322ba2a](https://github.com/pi-contrib/pi-fusion/commit/322ba2a4e995e4263c47e86ea3c7ff66a9804ca5))

## [0.2.3](https://github.com/pi-contrib/pi-fusion/compare/v0.2.2...v0.2.3) (2026-11-28)


### Bug Fixes

* remove /fusion command; config file is the single source of truth ([e3f76e5](https://github.com/pi-contrib/pi-fusion/commit/e3f76e56c2c87184e200e130381a6a1b6e534ee2))

## [0.2.2](https://github.com/pi-contrib/pi-fusion/compare/v0.2.1...v0.2.2) (2026-11-28)


### Bug Fixes

* **ui:** drop tier labels from live lines and show model display names ([6d7e036](https://github.com/pi-contrib/pi-fusion/commit/6d7e0363c4c85f9a894a7878388a97188c3bde13))
* update tests for removed effort fields and apply formatting ([57aa86c](https://github.com/pi-contrib/pi-fusion/commit/57aa86c30e018a82387f8785229cc3c9bb77adc2))

## [0.2.1](https://github.com/pi-contrib/pi-fusion/compare/v0.2.0...v0.2.1) (2026-11-28)


### Bug Fixes

* rename virtual model display label to Auto ([797ae4c](https://github.com/pi-contrib/pi-fusion/commit/797ae4cb72d4f8526028c8327ec1a351f2d5c3ae))

## [0.2.0](https://github.com/pi-contrib/pi-fusion/compare/v0.1.0...v0.2.0) (2026-11-28)


### Features

* report all config errors with field paths and configured refs ([87e3d2c](https://github.com/pi-contrib/pi-fusion/commit/87e3d2c732562d3144195c54106b33db136dddb6))
* surface review verdicts, labeled revisions, and startup checks ([aa62e74](https://github.com/pi-contrib/pi-fusion/commit/aa62e74f39ca5133f4f74ea64e9eb2d0d239e3ed))
* **ui:** overhaul status line, review card, and virtual model UX ([2b412e7](https://github.com/pi-contrib/pi-fusion/commit/2b412e728a08a02026f5cf90b9c57dae301ab2db))


### Bug Fixes

* exclude sensitive paths from review diffs and status ([d7c3262](https://github.com/pi-contrib/pi-fusion/commit/d7c3262e9e596d6aa1a7aa338fb3e8c598964081))

## 0.1.0 (2026-11-27)


### Features

* add Fusion virtual-model workflows and effort levels ([598a617](https://github.com/pi-contrib/pi-fusion/commit/598a6178de533120582a23e37bf278ab6fe5c64c))
* add global config and optional review budgets ([5e70feb](https://github.com/pi-contrib/pi-fusion/commit/5e70feb616840639866faba1e22032861b92326e))
* add one-task Fusion workflow override ([c65a1b1](https://github.com/pi-contrib/pi-fusion/commit/c65a1b1a9d4759018216d2017ed5e4f4bc3fba5e))
* improve review evidence and explain Fusion routes ([42b9a2e](https://github.com/pi-contrib/pi-fusion/commit/42b9a2e58386ba20c133d066c7f24b1d21ab5348))

## Changelog

Release Please maintains this file when a release PR is merged.
