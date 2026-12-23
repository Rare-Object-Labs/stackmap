# Security

StackMap is a self-hosted homelab inventory application. It has no user accounts, no built-in
authentication, and no cloud component; the operator is responsible for the network boundary around the
deployment. See [Network exposure and authentication](README.md#network-exposure-and-authentication) for
the required safe-access posture (private interface binding, firewall, VPN, and a reverse proxy with
authentication when anything must be reachable remotely).

## Supported versions

Only the most recent published release receives security attention. Pin a specific versioned tag
(for example `ghcr.io/rare-object-labs/stackmap:1.6.0`) or an image digest. A `latest` tag is produced
only when publication is explicitly dispatched from the default branch, so it is not a reliable release
pointer.

## Reporting a vulnerability

Please report security vulnerabilities responsibly and do not open a public issue with exploit details.

- Preferred: open a **GitHub Security Advisory** for this repository (Security tab > Report a
  vulnerability) when that option is available, or email the maintainer via the address associated
  with the organization if you have it.
- If no private channel is available, open a regular issue describing the concern in general terms
  without a working exploit, and the maintainers will coordinate privately.

Include the affected version tag, a concise description, and steps to reproduce. Please allow time for
a response before any public disclosure.

## Scope

- Confirmed security defects in the published image or the documented self-hosted workflow are in scope.
- Misconfiguration of the operator's own network, firewall, reverse proxy, or the Docker/Portainer
  targets StackMap connects to is the operator's responsibility and is not a StackMap vulnerability.
- There is no bug bounty program at this time.
