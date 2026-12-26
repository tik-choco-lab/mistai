# Identity: `@tik-choco/mistai/identity`

DID keys, the signed hello that finds peers, and grants, which say what a DID may do. The parts that
`Network` uses are also exported from the package root.

Pairing, stored grants, renewal and state records are in `@tik-choco/mistseed/auth`. mistai does not
repeat them.

## Modules

- **didKey**: `PublicDidIdentity` / `DidIdentity` types, `createDidIdentity()` /
  `publicDidIdentity()` / `parseStoredDidIdentity()`, `signStringWithDidIdentity()` /
  `verifyStringWithDid()`, and the did:key codec (`didKeyFromEd25519PublicKey`,
  `didKeyFromPublicKeyMultibase`, `ed25519PublicKeyFromDidKey`, `isEd25519DidKey`,
  `publicKeyMultibaseFromEd25519`). Nothing here reads or writes localStorage.

  A `did:key` whose public key is a small-order point or a non-canonical encoding is not accepted:
  `isEd25519DidKey` and `verifyStringWithDid` return `false`, `ed25519PublicKeyFromDidKey` returns
  `undefined`, and the `didKeyFrom*` helpers throw. Generated keys are never affected.

  `parseStoredDidIdentity` sets `createdAt` to `1970-01-01T00:00:00.000Z` when the record has none. Up to 0.11.0
  it used the current time, so saving the result again made an old key look new.
- **stableStringify**: the deterministic JSON that is signed. Object keys are sorted by UTF-16
  code unit, independent of the user's locale, and `undefined` fields are dropped. Up to 0.11.0 keys
  were sorted with `localeCompare`. If your signed wires have field names that differ in case or
  punctuation at the same position (`updatedAt` / `updated_at`, `avatarUrl` / `avatars`), the two
  orders differ, and signatures made by one version do not verify in the other.
- **wire**: `signWire(fields, identity)`, `verifyWire(wire)` and `resolveWireSender(wire)`, which returns
  the DID that signed the wire, or `null` if the signature is not valid.
- **peer-auth**: the `mistl-did-hello-v1` handshake. A hello finds and displays peers. It never decides access.
- **grant**: Grant v1 (`mist-grant`), described below.

## Peer authentication verification (T08)

**Verified in unit tests.** With an in-memory transport, `src/__tests__/peer-session.test.ts`
confirms that a provider accepts requests from an authenticated, allowlisted DID and denies
access based on a node ID alone. A request received before authentication remains unverified
even if a session starts while the request is pending.

**Unverified in real browsers.** The T08 end-to-end test was deferred and has not passed.
Independent verification did not pass, and no rerun is planned. The same access decisions
remain unverified over both direct and relayed browser connections.

## Grants

A grant is a signed permission for one purpose (`use`), with actions, a resource and an expiry. The format and
the rules for checking it are in the
[protocol](https://github.com/tik-choco-lab/protocol/blob/develop/docs/plans/auth/grant.md), which is still a
draft; mistai runs its test vectors.

| `rel` | The holder is | Effect |
|---|---|---|
| `device` | the issuer's own device | The rules for the issuer apply to the device. The grant itself permits nothing |
| `guest` | somebody else | The holder may do what the grant says, if you trust the DID at the root of the chain |

- `issueGrant(identity, options)` signs one. Without `ttlMs` it lasts 14 days for `chat` and `profile`, 24 hours for
  `tunnel` and `agreement`, and 7 days for the others.
- `verifyGrant(raw, { holder, verifier, use, act, res, trustedRoots, state? })` decides on one request. Pass the bytes
  as received, and as `holder` only a DID proven by a peer session or a signature.
- `checkGrant(raw)` checks form and signatures only. Use it before storing a grant.

`Network` exchanges grants and `ProviderAuthorizer` accepts them for AI requests:

```ts
import { issueGrant, Network } from '@tik-choco/mistai'

// Provider: let another person use our AI for a week.
const grant = await issueGrant(identity, { aud: friendDid, rel: 'guest', use: 'ai', act: ['infer'] })
await network.deliverGrant(friendNodeId, grant)

// Consumer: hold a saved grant. It is presented to the peers that need it.
// onGrantDelivered fires when a peer issues one to us; save it and addGrant() it next time.
new Network({ createNode, peerAuth: { identity, grants: [savedGrant], onGrantDelivered: save } })
```

See [Peer identity and grants](api.md#peer-identity-and-grants) for the options and methods.

## Moving from delegations and capabilities

**Breaking change for DID pairing.** Grant v1 replaces `DelegationV1` and `mistl-cap-v1`.
Neither old format is accepted. There is no compatibility switch or automatic conversion.
**Pair every previously paired device again**, keeping its existing DID and keys.

### Re-pair each device

1. Update the issuing app and all devices to versions that support Grant v1. If you use mistl,
   update it first to **v0.4.0-beta.4 or a later version with Grant v1 support**.
   v0.4.0-beta.3 and earlier cannot issue these grants.
2. Open the app's pairing screen on the device and request a new grant for each required use.
   On the issuing side, check the device and requested permissions before approving.
3. Ask the provider to reissue any separately granted AI access for the device's DID.
   AI inference requires `use: "ai"`, `act: "infer"` and `res: "*"`. A chat grant alone does not cover it.
4. Rejoin the room on that device and check that the authorized service is available.
   Repeat for every other device, even if they belong to the same person.

### Update the app

Use the pairing screens or `requestGrants` from `@tik-choco/mistseed/auth`. Save the new grants
and load them into `peerAuth.grants` when creating the next `Network` (see [Grants](#grants)).

| Up to 0.11.0 | Now |
|---|---|
| `signWireWithDelegation(fields, identity, delegation)` | `signWire(fields, identity)`. To sign for a person, use the signed envelope v2 of mistseed |
| `resolveWireSender(wire)` returns the root | It returns the signer. `legacyDelegation: true` marks a wire with an old delegation: show it under the device's own name |
| `requestDelegation` and the other pairing functions | `requestGrants` in `@tik-choco/mistseed/auth` or its pairing screens |
| `loadDelegationFor`, `saveDelegation`, `subscribeDelegation` | `loadGrantFor`, `saveGrants`, `subscribeGrants` in `@tik-choco/mistseed/auth` |
| `signDelegation`, `issueCapability` | `issueGrant` |
| `checkCapability`, `verifyCapability` | `verifyGrant` |
| `peerAuth.capabilities`, `addCapability`, `heldCapabilities` | `peerAuth.grants`, `addGrant`, `heldGrants` |
| `deliverCapability`, `presentedCapabilities`, `checkPeerCapability` | `deliverGrant`, `presentedGrants`, `peerGrants` |
| `onCapabilityDelivered`, `onCapabilityPresented`, `onCapabilitySent` | `onGrantDelivered`, `onGrantPresented`, `onGrantsSent` |
| `revokeCapability`, `addIssuedCapability`, `onCapabilityRevoked` | `peerAuth.isRevoked` for this node; `peerAuth.state` for what issuers revoked |
