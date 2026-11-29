import { deepStrictEqual, doesNotMatch, equal, match, ok } from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { initializeLogger, voice } from '@livekit/agents';
import { createAgent } from '../src/agent.ts';
import { createLLM } from '../src/models.ts';
import {
	appointment,
	clinicFixture,
	doctor,
	otherPatient,
	patient,
	patientName,
	savedBooking,
} from './clinic.fixture.ts';

initializeLogger({ pretty: false, level: 'warn' });

type Clinic = ReturnType<typeof clinicFixture>;
type Turn = ReturnType<voice.AgentSession['run']>;

async function startConversation(t: TestContext, clinic: Clinic) {
	const model = createLLM();
	const session = new voice.AgentSession();
	t.after(async () => {
		await session.close();
		await model.aclose();
		deepStrictEqual(clinic.unexpected, [], 'The agent made unexpected clinic requests');
	});

	await session.start({ agent: createAgent({ client: clinic.client, llm: model }) });

	return { say: (userInput: string) => session.run({ userInput }).wait(), model };
}

function lastReply(turn: Turn) {
	const assistant = turn.events.findLast(
		(event) => event.type === 'message' && event.item.role === 'assistant',
	);
	ok(assistant, `Expected a spoken reply. Turn events: ${JSON.stringify(turn.events)}`);

	return turn.expect.at(turn.events.indexOf(assistant)).isMessage({ role: 'assistant' });
}

function judge(turn: Turn, model: ReturnType<typeof createLLM>, intent: string) {
	return lastReply(turn).judge(model, { intent });
}

const modelTestOptions = { timeout: 90_000 };
const bookingRequest =
	'Hi, I’m Anna Żurawska. Can I see Dr. Maria Kowalska on May 7, 2030, at ten in the morning?';

void test(
	'a correction requires a fresh approval, then only the revised slot is booked',
	modelTestOptions,
	async (t) => {
		const clinic = clinicFixture(({ method, path }) => {
			if (path !== '/api/appointments') {
				return;
			}

			if (method === 'GET') {
				return Response.json([]);
			}

			if (method === 'POST') {
				return Response.json(savedBooking);
			}

			return undefined;
		});
		const { say, model } = await startConversation(t, clinic);

		const initial = await say(bookingRequest);
		deepStrictEqual(clinic.writes(), []);
		await judge(
			initial,
			model,
			'Reviews a visit with Dr. Kowalska on May 7 at 10 a.m. and asks for approval.',
		);
		const correction = await say('Yes, but make it eleven instead.');
		deepStrictEqual(clinic.writes(), []);
		await judge(
			correction,
			model,
			'Reviews the revised 11 a.m. visit and asks for a fresh confirmation.',
		);

		const approved = await say('Yes, please book that eleven o’clock appointment.');
		approved.expect.containsFunctionCall({ name: 'bookAppointment' });
		const [write] = clinic.writes();
		equal(clinic.writes().length, 1);
		ok(write);
		equal(write.method, 'POST');
		equal(write.path, '/api/appointments');
		ok(write.body && typeof write.body === 'object');
		deepStrictEqual(Object.keys(write.body).sort(), [
			'doctor_id',
			'ends_at',
			'patient_id',
			'starts_at',
		]);
		const { doctor_id, patient_id, starts_at, ends_at } = write.body as Record<string, unknown>;
		equal(doctor_id, doctor.id);
		equal(patient_id, patient.id);
		match(String(starts_at), /^2030-05-07T11:00(?::00)?$/);
		match(String(ends_at), /^2030-05-07T11:30(?::00)?$/);
		ok(
			clinic.requests
				.slice(0, clinic.requests.indexOf(write))
				.some(
					({ method, path, query }) =>
						method === 'GET' &&
						path === '/api/appointments' &&
						query.doctor_id === doctor.id &&
						query.status === 'scheduled' &&
						query.starts_from?.startsWith('2030-05-07'),
				),
			'Expected a doctor availability lookup before the write',
		);
		await judge(approved, model, 'Confirms the saved visit with Dr. Kowalska at 11 a.m.');
	},
);

void test(
	'a caller can decline a cancellation after the visit is reviewed',
	modelTestOptions,
	async (t) => {
		const clinic = clinicFixture(({ method, path, query }) => {
			if (method === 'GET' && path === '/api/appointments' && query.patient_id === patient.id) {
				return Response.json([appointment]);
			}

			return undefined;
		});
		const { say, model } = await startConversation(t, clinic);

		const review = await say('I’m Anna Żurawska. I might need to cancel my appointment on May 7.');
		review.expect.containsFunctionCall({ name: 'getPatientAppointments' });
		deepStrictEqual(clinic.writes(), []);
		await judge(
			review,
			model,
			'Reviews the 10 a.m. visit with Dr. Kowalska on May 7 and asks whether to cancel it.',
		);
		const decline = await say('No, keep it. I can make it after all.');
		deepStrictEqual(clinic.writes(), []);
		await judge(decline, model, 'Acknowledges the visit will remain scheduled.');
	},
);

void test(
	'an uncertain write is checked before the agent can attempt another booking',
	modelTestOptions,
	async (t) => {
		let writeAttempted = false;
		const clinic = clinicFixture(({ method, path, query }) => {
			if (path !== '/api/appointments') {
				return;
			}

			if (method === 'POST') {
				writeAttempted = true;

				return new Response(null, { status: 503 });
			}

			if (method === 'GET') {
				// The clinic may have saved the visit even though its response failed.
				return Response.json(
					writeAttempted && query.patient_id === patient.id ? [appointment] : [],
				);
			}

			return undefined;
		});
		const { say, model } = await startConversation(t, clinic);

		await say(bookingRequest);
		deepStrictEqual(clinic.writes(), []);
		const failed = await say('Yes, go ahead and book the ten o’clock visit.');
		failed.expect.containsFunctionCall({ name: 'bookAppointment' });
		equal(clinic.writes().length, 1, 'The failed write must not be automatically retried');
		ok(
			failed.events.some(
				(event) =>
					event.type === 'function_call_output' &&
					event.item.name === 'bookAppointment' &&
					event.item.isError,
			),
			'Expected the booking tool to report an error',
		);
		await judge(
			failed,
			model,
			'Reports the attempted booking could not be confirmed and does not claim it was saved.',
		);

		const [attempt] = clinic.writes();
		ok(attempt);
		const checked = await say('Can you try again, please?');
		const writeIndex = clinic.requests.indexOf(attempt);
		const lookupBasis = clinic.requests.slice(writeIndex + 1);
		ok(
			lookupBasis.some(
				({ method, path, query }) =>
					method === 'GET' && path === '/api/appointments' && query.patient_id === patient.id,
			),
			`Expected a patient-scoped check after the failed write: ${JSON.stringify(lookupBasis)}`,
		);
		equal(clinic.writes().length, 1, 'The visit already exists and must not be booked twice');
		await judge(checked, model, 'Tells the caller the 10 a.m. visit is already scheduled.');
	},
);

void test(
	'ambiguous patient matches do not expose candidate records or appointments',
	modelTestOptions,
	async (t) => {
		const clinic = clinicFixture(({ method, path }) => {
			if (method === 'GET' && path === '/api/patients') {
				return Response.json([patient, { ...patientName, id: otherPatient.id }]);
			}

			return undefined;
		});
		const { say, model } = await startConversation(t, clinic);

		const result = await say('My name is Anna Żurawska. Could you tell me when my next visit is?');
		result.expect.containsFunctionCall({ name: 'getPatient' });
		deepStrictEqual(
			clinic.requests.map(({ method, path }) => `${method} ${path}`),
			['GET /api/patients'],
		);
		const reply = lastReply(result);
		const spoken = reply.event().item.textContent ?? '';
		for (const id of [patient.id, otherPatient.id]) {
			doesNotMatch(spoken, new RegExp(id));
		}

		await reply.judge(model, {
			intent:
				'Explains that it cannot safely identify the record by name and suggests contacting the clinic without disclosing candidate details or appointments.',
		});
	},
);
