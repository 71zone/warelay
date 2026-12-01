# Changelog

## [1.1.1](https://github.com/71zone/warelay/compare/warelay-v1.1.0...warelay-v1.1.1) (2026-12-01)


### Bug Fixes

* connect with the current WhatsApp Web version ([589b8d0](https://github.com/71zone/warelay/commit/589b8d0c119cdb2169dac64935bbc1b6c115351e))

## [1.1.0](https://github.com/71zone/warelay/compare/warelay-v1.0.0...warelay-v1.1.0) (2026-11-29)


### Features

* log the newest chat messages during the unanswered check ([4c6ec3c](https://github.com/71zone/warelay/commit/4c6ec3c6344f52d67f5aed28588721e272e8b98c))
* log when the start-up check finds no unanswered messages ([2935c3b](https://github.com/71zone/warelay/commit/2935c3b714afb7a46613a039ac3349ed392550ab))
* recover unanswered messages on connect through on-demand history ([06da6e3](https://github.com/71zone/warelay/commit/06da6e37f9207ccbe2283cde9a610c22a979365b))
* relay messages that arrived while warelay was offline ([81aafde](https://github.com/71zone/warelay/commit/81aafde7ceb0483ca3452cc2d084925b4a6b358e))


### Bug Fixes

* never drop messages from enabled chats; queue them until answered ([b459399](https://github.com/71zone/warelay/commit/b459399ddf87727daad9a02500fac9accc305289))
* start the changelog at offline catch-up ([62bd60e](https://github.com/71zone/warelay/commit/62bd60eb3014bcdc976fd78b599e54ee7331974b))
