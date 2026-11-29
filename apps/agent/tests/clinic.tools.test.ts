import { deepStrictEqual, match, rejects, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { initializeLogger, llm, voice } from '@livekit/agents';
import type { ClinicClient } from '../src/clinic/clinic.client.ts';
import ClinicTools from '../src/clinic/clinic.tools.ts';
import {
	appointment,
	booking,
	clinicFixture,
	day,
	doctor,
	newTimes,
	otherPatient,
	patient,
	patientName,
	savedBooking,
} from './clinic.fixture.ts';

initializeLogger({ pretty: false, level: 'warn' });

function registerCall(client: ClinicClient) {
	const tools = new ClinicTools(client).register();
	const session = new voice.AgentSession();

	return async (
		name: string,
		args: Parameters<llm.FunctionTool['execute']>[0] = {},
	): Promise<unknown> => {
		const tool = tools.find((candidate) => candidate.name === name) as llm.FunctionTool | undefined;

		if (!tool) {
			throw new Error(`Unregistered clinic tool: ${name}`);
		}

		const functionCall = llm.FunctionCall.create({
			callId: name,
			name,
			args: JSON.stringify(args),
		});
		const ctx = new voice.RunContext(session, voice.SpeechHandle.create(), functionCall);

		return await tool.execute(args, {
			ctx,
			toolCallId: name,
			abortSignal: new AbortController().signal,
		});
	};
}

void test('selects the unique patient and scopes their appointment lookup', async () => {
	const fixture = clinicFixture(({ path }) => {
		if (path === '/api/appointments') {
			return Response.json([appointment]);
		}

		return undefined;
	});
	const call = registerCall(fixture.client);

	deepStrictEqual(
		await call('getPatient', { first_name: 'ANNA', last_name: 'z\u0307urawska' }),
		patient,
	);
	deepStrictEqual(await call('getPatientAppointments', { status: 'scheduled' }), [
		{
			...appointment,
			time_zone: 'Europe/Warsaw',
			starts_at_local: '7 May 2030, 10:00',
			ends_at_local: '7 May 2030, 10:30',
		},
	]);
	deepStrictEqual(
		fixture.requests.map(({ path }) => path),
		['/api/patients', `/api/patients/${patient.id}`, '/api/appointments'],
	);
	deepStrictEqual(fixture.requests.at(-1)?.query, { patient_id: patient.id, status: 'scheduled' });
});

for (const { label, result, error } of [
	{ label: 'missing', result: () => Response.json([]), error: /Patient not found/ },
	{
		label: 'ambiguous',
		result: () => Response.json([patient, { ...patientName, id: otherPatient.id }]),
		error: /Multiple patients/,
	},
	{ label: 'failed', result: () => new Response(null, { status: 503 }), error: /HTTP 503/ },
]) {
	void test(`clears the previous patient selection when the lookup is ${label}`, async () => {
		let lookups = 0;
		const fixture = clinicFixture(({ path }) => {
			if (path === '/api/patients' && ++lookups === 2) {
				return result();
			}

			return undefined;
		});

		const call = registerCall(fixture.client);

		await call('getPatient', patientName);
		await rejects(call('getPatient', patientName), error);
		await rejects(call('getPatientAppointments'), /Select the current patient/);
		deepStrictEqual(
			fixture.requests.map(({ path }) => path),
			['/api/patients', `/api/patients/${patient.id}`, '/api/patients'],
		);
	});
}

void test('booking uses the selected patient and a fresh call has no selection', async () => {
	const fixture = clinicFixture(({ method, path }) => {
		if (method === 'POST' && path === '/api/appointments') {
			return Response.json(savedBooking);
		}

		return undefined;
	});
	const call = registerCall(fixture.client);
	await call('getPatient', patientName);
	const otherCall = registerCall(fixture.client);

	await rejects(otherCall('bookAppointment', booking), /Select the current patient/);
	deepStrictEqual(fixture.writes(), []);
	deepStrictEqual(await call('bookAppointment', booking), {
		...savedBooking,
		time_zone: 'Europe/Warsaw',
		starts_at_local: '7 May 2030, 11:00',
		ends_at_local: '7 May 2030, 11:30',
	});
	deepStrictEqual(fixture.writes(), [
		{
			method: 'POST',
			path: '/api/appointments',
			query: {},
			body: { ...booking, patient_id: patient.id },
		},
	]);
});

void test('a repeat call cannot write while the first booking is in flight', async () => {
	const pending = Promise.withResolvers<Response>();
	const fixture = clinicFixture(({ method, path }) =>
		method === 'POST' && path === '/api/appointments' ? pending.promise : undefined,
	);
	const call = registerCall(fixture.client);
	await call('getPatient', patientName);

	const first = call('bookAppointment', booking);
	const repeat = rejects(call('bookAppointment', booking), /still processing/);
	pending.resolve(Response.json(savedBooking));
	await Promise.all([first, repeat]);
	strictEqual(fixture.writes().length, 1);
});

for (const outcome of ['found', 'missing', 'lookup failed'] as const) {
	void test(`checks an uncertain booking without writing again when the visit is ${outcome}`, async () => {
		const fixture = clinicFixture(({ method, path }) => {
			if (path !== '/api/appointments') {
				return undefined;
			}

			if (method === 'POST' || outcome === 'lookup failed') {
				return new Response(null, { status: 503 });
			}

			return Response.json(outcome === 'found' ? [appointment, savedBooking] : []);
		});
		const call = registerCall(fixture.client);
		await call('getPatient', patientName);
		await rejects(call('bookAppointment', booking), /did not confirm the booking/);

		const result = call('bookAppointment', {
			doctor_id: doctor.id,
			starts_at: '2030-05-07T09:00:00Z',
			ends_at: '2030-05-07T11:30:00+02:00',
		});

		if (outcome === 'found') {
			deepStrictEqual(await result, {
				...savedBooking,
				time_zone: 'Europe/Warsaw',
				starts_at_local: '7 May 2030, 11:00',
				ends_at_local: '7 May 2030, 11:30',
				already_scheduled: true,
			});
		} else {
			await rejects(result, /booking is still unconfirmed/);
		}

		deepStrictEqual(fixture.requests.at(-1)?.query, {
			patient_id: patient.id,
			doctor_id: doctor.id,
			status: 'scheduled',
		});
		strictEqual(fixture.writes().length, 1);
	});
}

void test('a definite slot conflict allows a later booking attempt for that slot', async () => {
	let attempts = 0;
	const fixture = clinicFixture(({ method, path }) => {
		if (method === 'POST' && path === '/api/appointments') {
			return ++attempts === 1 ? new Response(null, { status: 409 }) : Response.json(savedBooking);
		}

		return undefined;
	});
	const call = registerCall(fixture.client);
	await call('getPatient', patientName);

	await rejects(call('bookAppointment', booking), /slot is unavailable/);
	await call('bookAppointment', booking);
	strictEqual(fixture.writes().length, 2);
	deepStrictEqual(fixture.unexpected, []);
});

void test('registration selects the saved patient and a failed registration clears it', async () => {
	const otherName = { first_name: otherPatient.first_name, last_name: otherPatient.last_name };
	let registrations = 0;
	const fixture = clinicFixture(({ method, path }) => {
		if (method === 'POST' && path === '/api/patients') {
			return ++registrations === 1
				? Response.json(otherPatient)
				: new Response(null, { status: 503 });
		}

		if (method === 'GET' && path === '/api/appointments') {
			return Response.json([]);
		}

		return undefined;
	});
	const call = registerCall(fixture.client);

	deepStrictEqual(await call('addPatient', otherName), otherPatient);
	deepStrictEqual(await call('getPatientAppointments'), []);
	deepStrictEqual(fixture.requests.at(-1)?.query, { patient_id: otherPatient.id });

	await rejects(call('addPatient', patientName), /HTTP 503/);
	await rejects(call('getPatientAppointments'), /Select the current patient/);
	deepStrictEqual(
		fixture.writes().map(({ path, body }) => ({ path, body })),
		[
			{ path: '/api/patients', body: otherName },
			{ path: '/api/patients', body: patientName },
		],
	);
});

void test('cannot cancel or reschedule a visit outside the selected patient’s appointment list', async () => {
	const fixture = clinicFixture(({ path, query }) => {
		if (path === '/api/appointments' && query.patient_id === patient.id) {
			return Response.json([]);
		}

		return undefined;
	});
	const call = registerCall(fixture.client);
	await call('getPatient', patientName);

	await rejects(
		call('cancelAppointment', { appointment_id: appointment.id }),
		/not found for the current patient/,
	);
	await rejects(
		call('rescheduleAppointment', { appointment_id: appointment.id, ...newTimes }),
		/not found for the current patient/,
	);
	deepStrictEqual(fixture.writes(), []);
	deepStrictEqual(fixture.unexpected, []);
});

void test('cannot reschedule a cancelled appointment', async () => {
	const fixture = clinicFixture(({ path, query }) => {
		if (path === '/api/appointments' && query.patient_id === patient.id) {
			return Response.json([{ ...appointment, status: 'cancelled' }]);
		}

		return undefined;
	});
	const call = registerCall(fixture.client);
	await call('getPatient', patientName);

	await rejects(
		call('rescheduleAppointment', { appointment_id: appointment.id, ...newTimes }),
		/cancelled appointment/,
	);
	deepStrictEqual(fixture.writes(), []);
});

for (const { name, args, body, saved } of [
	{
		name: 'cancelAppointment',
		args: { appointment_id: appointment.id },
		body: { status: 'cancelled' },
		saved: { ...appointment, status: 'cancelled' },
	},
	{
		name: 'rescheduleAppointment',
		args: { appointment_id: appointment.id, ...newTimes },
		body: newTimes,
		saved: { ...savedBooking, id: appointment.id },
	},
]) {
	void test(`${name} checks ownership and sends only the requested change`, async () => {
		const path = `/api/appointments/${appointment.id}`;
		const fixture = clinicFixture((request) => {
			if (request.path === '/api/appointments' && request.query.patient_id === patient.id) {
				return Response.json([appointment]);
			}

			if (request.method === 'PATCH' && request.path === path) {
				return Response.json(saved);
			}

			return undefined;
		});
		const call = registerCall(fixture.client);
		await call('getPatient', patientName);

		const result = await call(name, args);
		deepStrictEqual(fixture.requests.slice(-2), [
			{
				method: 'GET',
				path: '/api/appointments',
				query: { patient_id: patient.id },
				body: undefined,
			},
			{ method: 'PATCH', path, query: {}, body },
		]);
		deepStrictEqual(fixture.writes().length, 1);

		if (name === 'cancelAppointment') {
			deepStrictEqual(result, {
				...saved,
				time_zone: 'Europe/Warsaw',
				starts_at_local: '7 May 2030, 10:00',
				ends_at_local: '7 May 2030, 10:30',
			});
		} else {
			deepStrictEqual(result, {
				...saved,
				time_zone: 'Europe/Warsaw',
				starts_at_local: '7 May 2030, 11:00',
				ends_at_local: '7 May 2030, 11:30',
			});
		}
	});
}

void test('availability forwards the local day, returns only busy times, and surfaces a failed lookup', async () => {
	let available = true;
	const fixture = clinicFixture(({ path }) => {
		if (path === '/api/appointments') {
			return available ? Response.json([appointment]) : new Response(null, { status: 503 });
		}

		return undefined;
	});
	const call = registerCall(fixture.client);
	const query = { ...day, doctor_id: doctor.id };
	const result = await call('getDoctorAppointmentsByDate', query);

	deepStrictEqual(fixture.requests[0]?.query, { ...query, status: 'scheduled' });
	deepStrictEqual(result, [
		{
			doctor_id: doctor.id,
			starts_at: appointment.starts_at,
			ends_at: appointment.ends_at,
			time_zone: 'Europe/Warsaw',
			starts_at_local: '7 May 2030, 10:00',
			ends_at_local: '7 May 2030, 10:30',
		},
	]);

	available = false;
	await rejects(call('getDoctorAppointmentsByDate', query), (error: Error) => {
		match(error.message, /HTTP 503/);

		return true;
	});
	strictEqual(fixture.requests.length, 2);
});
