# ClinicLine

ClinicLine is a voice receptionist for a fictional Polish clinic. Its agent, **Klara**, opens each call in Polish and can continue in English. Callers can register, find an available doctor, book a visit, and look up, reschedule, or cancel appointments.

> “My name is Jan Wiśniewski. Does Dr. Anna Kowalska have a morning appointment next week?”

Both names are in the demo database. Klara looks up Jan, checks the doctor's schedule, and offers a slot in Warsaw local time. Try asking for a later slot when she reads it back. Klara is prompted to review the new time and ask for confirmation again before booking.

## How it works

```mermaid
flowchart LR
    Caller(["Caller"]) <-->|Audio| Room["LiveKit room"]
    Room <-->|Audio| Agent["Klara · Node.js worker"]
    Agent <-->|Speech recognition, LLM, speech synthesis| Inference["LiveKit Inference"]
    Agent <-->|HTTP| API["Fastify clinic API"]
    API <-->|Drizzle ORM| DB[(SQLite)]
```

Three TypeScript packages share a pnpm workspace.

| Component                                  | Responsibility                                                                                                                                                                                                               |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Voice agent](apps/agent/src)              | LiveKit Agents runs a speech-to-text → language model → text-to-speech pipeline. By default, Gemini handles speech and Gemma chooses responses and tools. Adaptive interruption handling lets the caller speak up mid-reply. |
| [Clinic API](apps/server/src/modules)      | Fastify serves doctors, patients, clinic policy, and appointments. It checks scheduling rules and doctor availability before saving a booking through Drizzle ORM.                                                           |
| [Shared contracts](packages/contracts/src) | Zod schemas define the HTTP payloads. The server uses them to validate requests, and the agent uses the same schemas to check API responses at runtime.                                                                      |

### Scheduling and failure handling

- **Two patients share a name.** The lookup clears the current selection, and Klara directs the caller to the clinic. General availability tools return only the doctor and occupied times. Moving or cancelling a visit requires an appointment from the selected patient's schedule. [Clinic tools](apps/agent/src/clinic/clinic.tools.ts)
- **The API saves a booking but the response fails.** If the caller asks to try again in the same call, the booking tool checks for a matching visit. It can report the saved appointment or leave the outcome unconfirmed without sending a second booking request. [Recovery tests](apps/agent/tests/clinic.tools.test.ts)
- **A caller says “next week.”** Klara gets the current time and clinic timezone from the API. The server interprets local times in `Europe/Warsaw` and enforces 30-minute weekday slots between 07:00 and 19:00 within a 30-day booking window. [Scheduling rules](apps/server/src/modules/appointments/appointments.validator.ts) · [Time conversion](apps/server/src/shared/time.ts)

## Run locally

### Start the clinic API

With **Node.js 24+** and **pnpm 10**, run these commands from the repository root. The API and offline tests run without LiveKit credentials.

```sh
pnpm install --frozen-lockfile
pnpm --filter @clinicline/contracts build
pnpm --filter clinicline-server db:seed
pnpm dev:server
```

The seed applies migrations, adds two fictional doctors and six patients, and fills part of the coming week's schedule. The API listens on `127.0.0.1:3000` and stores its data in `apps/server/data/clinicline.db`. Use fictional patient details because the demo selects records by name alone.

Check the API and list the seeded doctors from another terminal.

```sh
curl http://127.0.0.1:3000/health
curl http://127.0.0.1:3000/api/doctors
```

### Talk to Klara

Use a LiveKit Cloud development project with Inference access and the LiveKit CLI (`lk`). The worker's dev script registers the agent as `klara` on that project's `production` dispatch target. [LiveKit CLI setup](https://docs.livekit.io/intro/basics/cli/)

Create the worker's local configuration from the repository root.

```sh
cp apps/agent/.env.example apps/agent/.env.local
```

Set `LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET` in that file. The example points to the local clinic API and includes the default speech and language models. Leave the API running and start the worker in the second terminal.

```sh
pnpm dev:agent
```

Open the Agent Console link printed by the CLI, choose **Start a session**, and enable your microphone. Try the question about Dr. Kowalska above, then ask Klara to read back your appointments. [LiveKit voice quickstart](https://docs.livekit.io/agents/start/voice-ai/#speak-to-your-agent)

## Testing

After building the shared contracts, run the workspace checks from the repository root.

```sh
pnpm test    # Offline tool tests and a scripted LiveKit session
pnpm check   # Type checking, linting, and formatting
pnpm build   # Build the contracts and API, type-check the worker
```

With LiveKit credentials configured, `pnpm --filter clinicline-agent test:behavior` exercises the model's conversation decisions against a fictional clinic, including a caller who declines a cancellation.

Three text simulations cover a corrected booking in Polish, moving one of two visits in English, and recovering a booking after an HTTP 503. Each checks the final appointment records and the number of writes. In the recovery scenario, passing requires exactly one booking request and a subsequent lookup of that patient's visits. [Scenarios](apps/agent/scenarios.yaml) · [Final-state assertions](apps/agent/tests/simulation.fixture.ts) · [Simulation workflow](.github/workflows/simulations.yml)

To run the simulations with the CLI linked to your LiveKit development project, start in the repository root.

```sh
cd apps/agent
lk agent simulate text --scenarios scenarios.yaml tests/simulate.ts
```
