import type { Appointment, ClinicInformation, Doctor, Patient } from '@clinicline/contracts';
import { ClinicClient } from '../src/clinic/clinic.client.ts';

export const patient = {
	id: '00000000-0000-4000-8000-000000000001',
	first_name: 'Anna',
	last_name: 'Żurawska',
} satisfies Patient;

export const otherPatient = {
	id: '00000000-0000-4000-8000-000000000002',
	first_name: 'Marek',
	last_name: 'Testowy',
} satisfies Patient;

export const doctor = {
	id: '00000000-0000-4000-8000-000000000003',
	first_name: 'Maria',
	last_name: 'Kowalska',
} satisfies Doctor;

export const patientName = { first_name: patient.first_name, last_name: patient.last_name };

export const day = { starts_from: '2030-05-07T00:00:00', starts_to: '2030-05-08T00:00:00' };
export const newTimes = { starts_at: '2030-05-07T11:00:00', ends_at: '2030-05-07T11:30:00' };
export const booking = { doctor_id: doctor.id, ...newTimes };

export const appointment = {
	id: '00000000-0000-4000-8000-000000000004',
	doctor_id: doctor.id,
	patient_id: patient.id,
	starts_at: '2030-05-07T08:00:00Z',
	ends_at: '2030-05-07T08:30:00Z',
	status: 'scheduled',
} satisfies Appointment;

export const savedBooking = {
	...appointment,
	id: '00000000-0000-4000-8000-000000000005',
	starts_at: '2030-05-07T09:00:00Z',
	ends_at: '2030-05-07T09:30:00Z',
} satisfies Appointment;

const clinicPolicy = {
	now: '2030-05-06T07:00:00Z',
	timeZone: 'Europe/Warsaw',
	opensAt: '08:00',
	closesAt: '17:00',
	appointmentMinutes: 30,
	operatingDays: [1, 2, 3, 4, 5],
	bookingHorizon: 30,
} satisfies ClinicInformation;

interface ClinicRequest {
	method: string;
	path: string;
	query: Record<string, string>;
	body: unknown;
}

export function clinicFixture(
	respond?: (request: ClinicRequest) => Response | Promise<Response> | undefined,
) {
	const requests: ClinicRequest[] = [];
	const unexpected: ClinicRequest[] = [];

	const client = new ClinicClient('https://clinic-fixture.invalid/api', (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		const request: ClinicRequest = {
			method: init?.method ?? 'GET',
			path: url.pathname,
			query: Object.fromEntries(url.searchParams),
			body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
		};
		requests.push(request);
		const override = respond?.(request);

		if (override) {
			return Promise.resolve(override);
		}

		switch (`${request.method} ${request.path}`) {
			case 'GET /api/clinic':
				return Promise.resolve(Response.json(clinicPolicy));
			case 'GET /api/doctors':
				return Promise.resolve(Response.json([doctor]));
			case 'GET /api/patients':
				return Promise.resolve(Response.json([patient, otherPatient]));
			case `GET /api/patients/${patient.id}`:
				return Promise.resolve(Response.json(patient));
			default:
				unexpected.push(request);

				return Promise.reject(
					new Error(`Unexpected fixture request: ${request.method} ${request.path}`),
				);
		}
	});

	return {
		client,
		requests,
		unexpected,
		writes: () => requests.filter(({ method }) => method !== 'GET'),
	};
}
