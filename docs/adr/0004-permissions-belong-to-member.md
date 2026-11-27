# Permissions belong to the Member, not to the Join Key

A Join Key is only a credential that binds a Device to a Member. Permissions are resolved at request time from the Member's Role and never from the key that was used to enroll. The control that let an operator edit a key's Role is gone, and the stored column (`join_keys.role_id`) goes with the Join-Key work rather than with the page rebuild. The alternative — letting a key carry its own permissions — was rejected because identity follows the Member, not the machine; key-scoped permissions would let two Devices of the same Member diverge and would turn re-enrolling into a silent permission change.

## Considered Options

- **Let a Join Key carry its own Role**: rejected because identity is meant to follow the Member, so rotating a key must not change what that person can do.
- **Keep `join_keys.role_id` as a synchronized copy**: rejected because the server already forces it to equal the Member's Role, which makes it a second source of truth with no independent meaning.
