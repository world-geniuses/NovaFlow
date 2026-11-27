# Each Device approves a fixed Plugin Release

Plugin Deployment targets selected Members and their Devices, but approval belongs to each Device independently. Administrators may deploy only an approved, version-specific Plugin Release from the team library; changing the version requires fresh consent, and an accepted task runs on the next DSH startup. This separates the administrator's decision to offer a plugin from the member's decision to install it on a particular Device, while keeping progress visible for every target.

## Considered Options

- **One Member approval for all Devices**: rejected because one Member can operate several Devices and chooses installation separately on each.
- **Silent updates after a single approval**: rejected because consent to one release does not authorize installing later versions.
- **Arbitrary external installation addresses**: deferred; the initial scope uses approved releases from the team library.
