# MortalOS

**[Try the live Lab](https://mortal-os.com/)** · [한국어](README.ko.md) · [Engineering reference](docs/ENGINEERING_REFERENCE.md) · [Apache 2.0](LICENSE)

**What happens to a file’s history when the browser that created it closes?**

MortalOS is an experimental open-source protocol from [ASTRANTIS Inc.](https://developers.astrantis.net/en/company).
It lets one participant hand another the authority to sign the next entry in a
resource’s history. We call that authority **custody**. Anyone with the public
record can check the history. Copying the file alone grants no signing authority.

In the Lab, two browsers use different keys. A hands custody to B, then goes
offline. B recovers the file and adds a new entry under the same identifier.

| What to watch | A creates | B accepts | B continues after A closes |
| --- | --- | --- | --- |
| Who can sign next | A | B | B |
| History sequence | 1 | 2 | 3 |
| Resource identity | Assigned once | Unchanged | Unchanged |

## Try a handoff

Use **two separate Chrome profiles** and a test file between **1 byte and 128 KiB**,
such as a text file containing `hello`. Two tabs in one profile share storage.
Use non-sensitive data and keep the join link private.

1. **A** · Open the [Lab](https://mortal-os.com/), select the file and click **Create in Browser A**.
2. **B** · Open A’s copied join link or scan its QR code in the second profile. For restart recovery, check **Save B on this device for restart** before clicking **Join in Browser B**.
3. **A → B** · In A, click **Approve A → B handoff**. Switch to B, click **Accept custody in B** and wait for sequence **2**.
4. **A** · Once A shows the handoff is complete, click **Remove Browser A authority**, then close A.
5. **B** · Click **Continue in Browser B**, then **Download recovered bytes**. Compare the download with the original.

**Expected result** — B keeps the same `organism_id` and advances to sequence **3**.
The Lab deliberately damages one of three local recovery copies. B rejects that
copy and reconstructs the exact file from the other two.
Open **Inspect canonical evidence** to examine the signed history.

**If A closes early** — B can still accept custody if it already received A’s
signed proposal. Without that proposal, B cannot complete the handoff.

**If the relay goes offline** — Once B has the file and A’s signed proposal, B can
accept custody locally. At sequence 2, B can continue without waiting for A’s
presence to change. Sequence 3 and the download are available even while publication is
pending. B retries the same signed public records in order. By default, closing
or reloading B loses local custody and unsent records.

### Restart B without A or the relay

If you opted in before joining, wait until B shows **2** and confirms the save.
Close both browsers. Within **24 hours of joining**, reopen the Lab at the same
origin in B’s original browser profile and select **Restore saved B**. The Lab
page itself must load. No join link, live A or relay response is needed. Download
the recovered file and continue to **3**. Restoring again at **3** lets you
download the same bytes and retry outstanding deliveries without advancing twice.

The profile holds one saved handoff in IndexedDB. It includes a non-extractable
key, signing history, three signed copies containing the file and pending public
records. Keep only one B tab active. A missing key, expiry, interrupted signing
batch or fewer than two verified copies disables signing. **Delete saved B**
removes this local record including outstanding deliveries. On expiry the Lab
removes the signing key when it next checks, pauses delivery and keeps verified
files available for read-only download. Site data loss, profile rollback
and compromised same-origin scripts remain outside this experiment.

## What the experiment shows

- **Transport.** The public Lab requires a direct WebRTC connection. Its HTTP relay carries connection signals and public records. An [isolated network rehearsal](docs/R2_NETWORK_PILOT.md) exercises TURN and reconnects before approval with temporary credentials.
- **Verification.** Each browser checks the handoff locally. Each keeps its own private key. The relay cannot decide who has custody.
- **Limits.** Three copies in B share one failure domain. This experiment offers no guarantee of confidentiality, independent backups or deletion of every other copy. Keep the original file.

The protocol also has a Node.js SDK and CLI. The [claim matrix](docs/CLAIM_MATRIX.md)
records which behaviors have been demonstrated and under what conditions.

## Run the Lab locally

Use Node.js **22.12 or later** and npm for the development tools.

```sh
git clone https://github.com/astrantis3/mortalos.git
cd mortalos
npm ci
npm run dev:lab
```

Open the printed URL in A and follow the steps above. The local server supplies
the relay and a model fixture. No Cloudflare or OpenAI credentials are required.

## Explore the project

| I want to… | Start here |
| --- | --- |
| Use the SDK or CLI | [Continuity examples](docs/ENGINEERING_REFERENCE.md#public-continuity-api-and-cli) · [Resource contracts](docs/RESOURCE_CONTRACT.md) |
| Understand how custody works | [Protocol](docs/PROTOCOL.md) · [Architecture](docs/ACCESS_ARCHITECTURE.md) · [Threat model](docs/THREAT_MODEL.md) |
| Troubleshoot a handoff | [Browser support](docs/BROWSER_PARTICIPANT_COMPATIBILITY.md) · [Rejection codes](docs/REJECTION_CODES.md) |
| Check the evidence | [Test coverage by requirement](docs/TRACEABILITY.md) · [Archived documents](docs/archive/README.md) |
| Contribute | [Contributing](CONTRIBUTING.md) · [Implementation plan](docs/IMPLEMENTATION_PLAN.md) · [Agent workflow](docs/AGENT_COLLABORATION.md) |

[All documentation](docs/README.md) · [Third-party notices](THIRD_PARTY_NOTICES.md)

<details>
<summary>Reproducibility reference for maintainers</summary>

The fixed H2 corpus contains 10,000 cases from seed `1297044052`. Its expected trace digest is

```text
19fa3080831cb94f29bfda2e7e1f04f86927057f0823834a6bcbc7d746e25399
```

The verification gates run in this order.

`R1-C wire-only Lab → deterministic state → durable endpoint → transport-neutral runtime → Durable Object relay → two-browser succession → three-endpoint 2-of-3 repair`

</details>
