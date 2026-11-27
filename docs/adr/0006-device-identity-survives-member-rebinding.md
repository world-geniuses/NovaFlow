# Device identity survives Member rebinding

A Device keeps its identity when it re-enrolls or changes Member; Enroll moves the existing Device row to the new Member and rotates both Control Plane and Gateway credentials. Historical Usage Reports and Gateway Metering remain owned by the Member recorded at the time, so rebinding never transfers usage or quota.

Installation identity follows `DSH_FLEET_HOME`, which the CLI and Agent Plugin already share for enrollment credentials, rather than the current profile or hostname. A private, persistent installation secret proves possession of the identity; an old Device may be adopted with its prior device token, while duplicate legacy rows without reliable identity are not automatically merged.

Keeping a separate Device row for each Member was rejected because it would count one installation several times and change its displayed ID on every account switch. Device-scoped Plugin Release consent stays device-scoped (ADR-0005); Member-targeted tasks must check the current binding before offering member-specific work.
