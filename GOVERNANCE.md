# How UserTasks is run

UserTasks is an open source project maintained by the UserTasks team, the
people who build it. This page sets out who makes decisions, how changes get
in, and how releases are made.

## Maintainers

The UserTasks team maintains the project. Maintainers:

- review and merge pull requests;
- decide what goes into each release, and when it ships;
- sign releases and gallery packages;
- handle security reports (see [SECURITY.md](SECURITY.md));
- enforce the [code of conduct](CODE_OF_CONDUCT.md).

## How decisions are made

- Issues and pull requests on GitHub are where work is proposed, discussed
  and reviewed. Anyone can follow and comment.
- For anything larger than a fix, open an issue first so the approach can be
  agreed before code is written.
- Maintainers make the final call on design and scope. When we turn down a
  proposal, we say why in the issue or pull request.

## How changes get in

- Every change, including changes from maintainers, goes through a pull
  request against `main`.
- A maintainer reviews each pull request before it is merged.
- Type checks, tests and a production build must pass. Changes to the
  database schema must be additive, so that upgrading never removes data.
- Contributions are licensed under Apache-2.0, the same licence as the rest
  of the code (see [CONTRIBUTING.md](CONTRIBUTING.md)).

## Releases

- Releases are tagged on GitHub with release notes.
- Release container images are signed, and installers verify a signed
  checksum file before they install anything.
- Upgrades apply database migrations automatically. Migrations never drop
  data.

## Open source and paid extensions

- The platform in this repository is Apache-2.0 and is complete on its own.
  You can build and run business apps with it, including on servers with no
  internet access.
- Paid extensions (for example SharePoint, Infrastructure and Processing) and
  support are sold separately. They are not in this repository, and you do
  not need them to run UserTasks.

## Changes to this document

Maintainers update this document through a pull request, like any other
change.
