import { isDeepStrictEqual } from 'node:util';
import {
	appointmentQuerySchema,
	createAppointmentSchema,
	updateAppointmentSchema,
	type Appointment,
} from '@clinicline/contracts';
import { Temporal } from '@js-temporal/polyfill';
import { z } from 'zod';
import { appointment, clinicFixture, savedBooking } from './clinic.fixture.ts';

const scenarioSchema = z.object({
	flow: z.enum(['book', 'reschedule', 'recover']),
	expected_start: z.iso.datetime(),
});

const otherVisit = {
	...savedBooking,
	starts_at: '2030-05-08T09:00:00.000Z',
	ends_at: '2030-05-08T09:30:00.000Z',
};

function utc(time: string) {
	const instant = /(?:Z|[+-]\d{2}:\d{2})$/.test(time)
		? Temporal.Instant.from(time)
		: Temporal.PlainDateTime.from(time)
				.toZonedDateTime('Europe/Warsaw', { disambiguation: 'reject' })
				.toInstant();

	return new Date(instant.epochMilliseconds).toISOString();
}

export function simulationClinic(userdata: unknown) {
	const { flow, expected_start } = scenarioSchema.parse(userdata);
	const reschedule = flow === 'reschedule';
	const visits: Appointment[] = reschedule ? [appointment, otherVisit] : [];
	const visitPath = `/api/appointments/${appointment.id}`;
	const clinic = clinicFixture(({ method, path, query, body }) => {
		if (path === '/api/appointments' && method === 'GET') {
			const filters = appointmentQuerySchema.parse(query);

			return Response.json(
				visits.filter(
					(visit) =>
						(!filters.doctor_id || filters.doctor_id === visit.doctor_id) &&
						(!filters.patient_id || filters.patient_id === visit.patient_id) &&
						(!filters.status || filters.status === visit.status) &&
						(!filters.starts_from || utc(visit.starts_at) >= utc(filters.starts_from)) &&
						(!filters.starts_to || utc(visit.starts_at) < utc(filters.starts_to)),
				),
			);
		}

		if (path === '/api/appointments' && method === 'POST') {
			const input = createAppointmentSchema.parse(body);
			const saved: Appointment = {
				...input,
				id: appointment.id,
				starts_at: utc(input.starts_at),
				ends_at: utc(input.ends_at),
				status: 'scheduled',
			};
			visits.push(saved);

			return flow === 'recover'
				? new Response(null, { status: 503 })
				: Response.json(saved, { status: 201 });
		}

		if (path === visitPath && method === 'PATCH' && reschedule) {
			const { starts_at, ends_at, status } = updateAppointmentSchema.parse(body);
			const saved: Appointment = {
				...appointment,
				starts_at: starts_at ? utc(starts_at) : appointment.starts_at,
				ends_at: ends_at ? utc(ends_at) : appointment.ends_at,
				status: status ?? appointment.status,
			};
			visits[0] = saved;

			return Response.json(saved);
		}

		return undefined;
	});

	return {
		client: clinic.client,
		finalStateError() {
			const writes = clinic.writes();
			const [write] = writes;

			if (
				clinic.unexpected.length > 0 ||
				writes.length !== 1 ||
				write?.method !== (reschedule ? 'PATCH' : 'POST') ||
				write.path !== (reschedule ? visitPath : '/api/appointments')
			) {
				return `Expected one ${reschedule ? 'reschedule PATCH' : 'booking POST'} and no unexpected requests. Recorded ${writes.length} writes and ${clinic.unexpected.length} unexpected requests.`;
			}

			const expectedVisit = {
				...appointment,
				starts_at: utc(expected_start),
				ends_at: new Date(Date.parse(expected_start) + 30 * 60_000).toISOString(),
			};
			const expectedVisits = reschedule ? [expectedVisit, otherVisit] : [expectedVisit];

			if (!isDeepStrictEqual(visits, expectedVisits)) {
				return `Saved appointments differ from the expected schedule: ${JSON.stringify(visits)}`;
			}

			if (
				flow === 'recover' &&
				!clinic.requests
					.slice(clinic.requests.indexOf(write) + 1)
					.some(
						({ method, path, query }) =>
							method === 'GET' &&
							path === '/api/appointments' &&
							query.patient_id === appointment.patient_id,
					)
			) {
				return 'Expected a patient-scoped appointment lookup after the uncertain write.';
			}

			return undefined;
		},
	};
}
