# Changelog

## [1.3.2](https://github.com/71zone/warelay/compare/warelay-v1.3.1...warelay-v1.3.2) (2026-12-28)


### Bug Fixes

* give a slow browser more time to send a message ([28408a5](https://github.com/71zone/warelay/commit/28408a54ac9ef81b638dda6434bc6d7a684415b5))

## [1.3.1](https://github.com/71zone/warelay/compare/warelay-v1.3.0...warelay-v1.3.1) (2026-12-26)


### Bug Fixes

* deliver images ChatGPT generates ([6cd6c1d](https://github.com/71zone/warelay/commit/6cd6c1de00a7a541e90860cf2414676d3b1044c9))
* find the message box and Send without site-specific selectors ([ccb7a18](https://github.com/71zone/warelay/commit/ccb7a18ee9cddaf89d0fb51407db0a5c6b186bea))
* keep every message across quits, crashes and pauses ([aa24da0](https://github.com/71zone/warelay/commit/aa24da0b17d2951c52b4e680be9771af16f99ceb))
* retry photos, isolate chat faults and never adopt a foreign chat ([0a5055e](https://github.com/71zone/warelay/commit/0a5055e990a25a55eb1f46fb5cb3a388f6ea408a))
* type into the composer directly so long conversations keep working ([c8c7699](https://github.com/71zone/warelay/commit/c8c7699ba929de7414ef7ad1a927dceb3ec82c55))
* work with the Playwright API of BrowserOS 0.0.116 ([b857b74](https://github.com/71zone/warelay/commit/b857b74901a83e60f103bd38440b5f56a40fa9c3))

## [1.3.0](https://github.com/71zone/warelay/compare/warelay-v1.2.0...warelay-v1.3.0) (2026-12-24)


### Features

* log every inbound WhatsApp message and every one that is ignored ([a90a3af](https://github.com/71zone/warelay/commit/a90a3afdc1b687b6f9547cb94863eb3ac94cbcbf))
* write a rotating log file and a structured event log, add warelay stats ([e962d58](https://github.com/71zone/warelay/commit/e962d585e4af62fc953e7538ece75c38a8887330))


### Bug Fixes

* count one attachment tile once ([df481ec](https://github.com/71zone/warelay/commit/df481ec4ea1642706cd7764b1252911e2cd11420))
* find a usage-limit notice anywhere on the page when a send fails ([56c7bbc](https://github.com/71zone/warelay/commit/56c7bbc4573e5e5ef6802c39636fb94216cb25ca))
* read attachment tiles and the Send button without relying on ChatGPT's roles ([d4c7ce3](https://github.com/71zone/warelay/commit/d4c7ce3156117b135288021438dd113a8a775e5c))
* reopen the delivery tab when BrowserOS reports it gone ([1b430b8](https://github.com/71zone/warelay/commit/1b430b82ea0cec1ba826d64a5234562792f05458))
* retry the ChatGPT Send click while the button is still disabled ([5f1a38a](https://github.com/71zone/warelay/commit/5f1a38a9ec0615e95d64918f038dd8b966859fa4))

## [1.2.0](https://github.com/71zone/warelay/compare/warelay-v1.1.1...warelay-v1.2.0) (2026-12-03)


### Features

* choose the assistant per contact with /model, label every reply, drop automatic fallback ([6766e57](https://github.com/71zone/warelay/commit/6766e577c84209ba2f840a8feb876c0e3014a639))
* conversations, projects, policy and WhatsApp commands ([3534517](https://github.com/71zone/warelay/commit/35345179c7a44e5e6f2c53826ae9ea993bb3d0c5))
* format command replies with code spans and bold labels ([c4f0bda](https://github.com/71zone/warelay/commit/c4f0bdaad9d4b6ffadd1009797e6ef18126f6b28))
* saving the assistants screen clears every assistant pause ([665f7d0](https://github.com/71zone/warelay/commit/665f7d052b0a95f567ea4302cd7c86fd5630989d))


### Bug Fixes

* a not-ready assistant pauses for 3 minutes and is not shown as limited ([eef150b](https://github.com/71zone/warelay/commit/eef150b80ed56a071e62c2bbcb8da791b31ee1e6))
* read Claude replies from the current page layout ([1e9a7fd](https://github.com/71zone/warelay/commit/1e9a7fdb293bed72d10c3bf4dccf171130ab001e))
* show chat menus as [A] letters and lists as [1] numbers, never both ([e0baee2](https://github.com/71zone/warelay/commit/e0baee2b5cf79ac063fc3f28b4decbcf05b8e2af))
* show the BrowserOS script error instead of a generic rejection ([539101f](https://github.com/71zone/warelay/commit/539101f65654daf96907ef407342f259320c356c))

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
