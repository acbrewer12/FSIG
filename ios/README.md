# iPhone app (TestFlight, invite-only)

A small native Swift app that shows https://hwfs.dpdns.org in a WKWebView and adds the
things a plain web view can't do on iPhone: printing (`window.print()`), saving and
sharing exported files (backup JSON, CSV, KML), native alert/confirm/prompt dialogs,
camera and microphone access, phone/text/email/ntfy links, pop-up windows, and an
offline screen with a retry button. Web changes go live without a new app build.

- `project.yml` is an [XcodeGen](https://github.com/yonaskolb/XcodeGen) spec. CI generates
  `FSIG.xcodeproj` from it, so there is nothing to open in Xcode and no Mac is needed.
- `.github/workflows/build-ios.yml` builds on a GitHub-hosted Mac. Without the Apple
  secrets it only checks the app compiles. With them it registers the bundle ID, signs
  with Apple's cloud signing, and uploads to TestFlight (see `fastlane/Fastfile`).
- A scheduled run on the 1st of each month uploads a fresh build, because TestFlight
  builds expire after 90 days.

Bundle ID: `com.hollidaywelding.fsig` · Home screen name: `HW Staff` (`CFBundleDisplayName`
in `project.yml`).

## Secrets

| Secret | Where it comes from |
| --- | --- |
| `ASC_KEY_ID` | App Store Connect > Users and Access > Integrations > App Store Connect API > Team Keys (key must have **Admin** access, which cloud signing needs) |
| `ASC_ISSUER_ID` | Same page, above the keys list |
| `ASC_KEY_P8` | Full text of the downloaded `AuthKey_XXXXXXXXXX.p8` file |
| `APPLE_TEAM_ID` | developer.apple.com > Account > Membership details |

## Testers

Create a TestFlight group named **Staff** (or set `TESTFLIGHT_GROUP`). If it is an
external group, every upload is sent to it and submitted for Beta App Review
automatically, and testers get an email invite.
