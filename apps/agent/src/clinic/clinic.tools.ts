import { llm } from '@livekit/agents';
import { z } from 'zod';
import { Temporal } from '@js-temporal/polyfill';
import {
	appointmentQuerySchema,
	createAppointmentSchema,
	createPatientSchema,
	type Appointment,
	type CreateAppointmentRequest,
	type Patient,
} from '@clinicline/contracts';
import { ClinicClient, ClinicHttpError } from './clinic.client.ts';

const dateRange = appointmentQuerySchema.pick({ starts_from: true, starts_to: true }).required();
const appointmentId = z.uuid().describe('Appointment ID returned by getPatientAppointments.');
const clinicTimeZone = 'Europe/Warsaw';

function bookingKey({ patient_id, doctor_id, starts_at, ends_at }: CreateAppointmentRequest) {
	const instant = (time: string) =>
		/(?:Z|[+-]\d{2}:\d{2})$/.test(time)
			? Temporal.Instant.from(time).epochMilliseconds
			: Temporal.PlainDateTime.from(time).toZonedDateTime(clinicTimeZone, {
					disambiguation: 'reject',
				}).epochMilliseconds;

	return JSON.stringify([patient_id, doctor_id, instant(starts_at), instant(ends_at)]);
}

export default class ClinicTools {
	private currentPatient: Patient | undefined;
	private readonly client: ClinicClient;
	private readonly bookingAttempts = new Map<string, 'in_flight' | 'check_required'>();

	constructor(client = new ClinicClient()) {
		this.client = client;
	}

	register = () => [
		...this.createClinicTools(),
		...this.createPatientTools(),
		...this.createDoctorTools(),
		...this.createAppointmentTools(),
	];

	private createClinicTools() {
		return [
			llm.tool({
				name: 'getClinicInfo',
				description: `
        Get clinic timezone, business hours, visit duration and booking policy.
        Use before scheduling or interpreting relative dates. Returns policy and the current UTC time.
        `,
				parameters: z.object({}),
				execute: async (_, { abortSignal }) => await this.client.getClinicPolicy(abortSignal),
			}),
		];
	}

	private createPatientTools() {
		return [
			llm.tool({
				name: 'addPatient',
				description: `
        Register a new patient using their first and last name, after they agree to registration.
        Returns the saved patient and selects them for this call. Look up an existing patient first;
        do not retry an uncertain registration.
        `,
				parameters: createPatientSchema,
				execute: async (patient, { ctx }) => {
					ctx.disallowInterruptions();
					this.currentPatient = undefined;
					this.currentPatient = await this.client.addPatient(patient);

					return this.currentPatient;
				},
			}),
			llm.tool({
				name: 'getPatient',
				description: `
        Find and select the caller by their first and last name. Returns only the unique matching patient.
        With no names, refreshes the current patient. Names select a record, not verified identity.
        Never use to browse other patients.
        `,
				parameters: createPatientSchema.partial(),
				execute: async ({ first_name, last_name }, { abortSignal }) => {
					if (!first_name || !last_name) {
						throw new llm.ToolError('Ask for both first and last name.');
					}

					this.currentPatient = undefined;

					const patients = await this.client.getPatients(abortSignal);
					const normalize = (name: string) => name.trim().normalize('NFC').toLocaleLowerCase('pl');

					const matches = patients.filter(
						(p) =>
							normalize(p.first_name) === normalize(first_name) &&
							normalize(p.last_name) === normalize(last_name),
					);

					if (matches.length !== 1) {
						throw new llm.ToolError(
							matches.length
								? 'Multiple patients share that name. Do not choose one or disclose their records; ask the caller to contact the clinic.'
								: 'Patient not found. Ask whether the caller wants to register.',
						);
					}

					this.currentPatient = matches[0];

					const id = this.patientId();

					this.currentPatient = undefined;
					this.currentPatient = await this.client.getPatient(id, abortSignal);

					return this.currentPatient;
				},
			}),
		];
	}

	private createDoctorTools() {
		return [
			llm.tool({
				name: 'getDoctors',
				description: `
        List clinic doctors and their IDs when choosing a doctor.
        Being listed does not mean a doctor has a free appointment; query their schedule separately.
        `,
				parameters: z.object({}),
				execute: async (_, { abortSignal }) => await this.client.getDoctors(abortSignal),
			}),
		];
	}

	private createAppointmentTools() {
		return [
			llm.tool({
				name: 'getAppointmentsByDate',
				description: `
        Get occupied times across doctors in a date range. starts_from is inclusive; starts_to is exclusive.
        For one day use midnight to the next midnight in clinic local time, without a UTC suffix.
        Returns busy times only, never patient details.
        `,
				parameters: dateRange,
				execute: async (range, { abortSignal }) =>
					this.busyTimes(
						await this.client.getAppointments({ ...range, status: 'scheduled' }, abortSignal),
					),
			}),
			llm.tool({
				name: 'getPatientAppointments',
				description: `
        Get appointments for the current patient selected by getPatient or addPatient.
        Returns appointment IDs, doctors, times and statuses.
        Use before choosing a visit to cancel or reschedule; clarify when multiple visits match.
        `,
				parameters: appointmentQuerySchema.pick({
					starts_from: true,
					starts_to: true,
					status: true,
				}),
				execute: async (query, { abortSignal }) =>
					(
						await this.client.getAppointments(
							{ ...query, patient_id: this.patientId() },
							abortSignal,
						)
					).map((appointment) => this.localTimes(appointment)),
			}),
			llm.tool({
				name: 'getDoctorAppointmentsByDate',
				description: `
        Get a doctor’s occupied times in a date range before offering a time. Use a doctor ID from getDoctors.
        Range start is inclusive, end exclusive; local ISO times are interpreted by the server in clinic timezone.
        Returns busy times without patient details, not reserved or guaranteed free slots.
        `,
				parameters: dateRange.extend({ doctor_id: z.uuid() }),
				execute: async (query, { abortSignal }) =>
					this.busyTimes(
						await this.client.getAppointments({ ...query, status: 'scheduled' }, abortSignal),
					),
			}),
			llm.tool({
				name: 'cancelAppointment',
				description: `
        Cancel one current-patient appointment after reviewing the doctor and time and receiving caller confirmation.
        Use an ID from getPatientAppointments. Changes status only; returns the saved appointment.
        `,
				parameters: z.object({ appointment_id: appointmentId }),
				execute: async ({ appointment_id }, { ctx }) => {
					await this.ownAppointment(appointment_id);
					ctx.disallowInterruptions();

					return this.localTimes(
						await this.client.updateAppointment(appointment_id, { status: 'cancelled' }),
					);
				},
			}),
			llm.tool({
				name: 'bookAppointment',
				description: `
        Book a visit for the current patient after checking policy, doctors and occupied times,
        reviewing exact details and receiving confirmation.
        Use local ISO times without offset for clinic local time; server handles DST.
        Returns the saved appointment. If a previous write is uncertain, check the patient's appointments.
        If the result has already_scheduled, tell the caller the visit is already on the schedule.
        `,
				parameters: createAppointmentSchema.omit({ patient_id: true }),
				execute: async (appointment, options) =>
					await this.bookAppointment({ ...appointment, patient_id: this.patientId() }, options),
			}),
			llm.tool({
				name: 'rescheduleAppointment',
				description: `
        Move one current-patient appointment after querying their visits, checking the doctor’s target schedule,
        reviewing the old and new time and receiving confirmation. Requeries current-patient appointments before updating.
        Changes times only, preserving doctor and status. Returns the saved appointment; never cancel then recreate.
        `,
				parameters: createAppointmentSchema
					.pick({ starts_at: true, ends_at: true })
					.extend({ appointment_id: appointmentId }),
				execute: async ({ appointment_id, ...times }, { ctx }) => {
					const appointment = await this.ownAppointment(appointment_id);

					if (appointment.status !== 'scheduled') {
						throw new llm.ToolError('A cancelled appointment cannot be rescheduled.');
					}

					ctx.disallowInterruptions();

					return this.localTimes(await this.client.updateAppointment(appointment_id, times));
				},
			}),
		];
	}

	private async bookAppointment(
		request: CreateAppointmentRequest,
		{ ctx, abortSignal }: llm.ToolOptions,
	) {
		let key: string;
		try {
			key = bookingKey(request);
		} catch {
			throw new llm.ToolError(
				'That time is invalid or ambiguous in Warsaw. Ask for a different time.',
			);
		}

		const attempt = this.bookingAttempts.get(key);

		if (attempt === 'in_flight') {
			throw new llm.ToolError('The clinic is still processing this booking.');
		}

		if (attempt === 'check_required') {
			return await this.checkExistingBooking(request, key, abortSignal);
		}

		ctx.disallowInterruptions();
		this.bookingAttempts.set(key, 'in_flight');

		let saved: Appointment;
		try {
			saved = await this.client.createAppointment(request);
		} catch (error) {
			if (error instanceof ClinicHttpError && (error.status === 400 || error.status === 409)) {
				this.bookingAttempts.delete(key);
				throw new llm.ToolError(
					error.status === 409
						? 'That slot is unavailable. Offer another time.'
						: 'The clinic rejected the appointment details. Review them before trying again.',
				);
			}

			this.bookingAttempts.set(key, 'check_required');
			throw new llm.ToolError(
				'The clinic did not confirm the booking. Tell the caller the outcome is uncertain. If asked to try again, check their appointments first.',
			);
		}

		this.bookingAttempts.delete(key);

		return this.localTimes(saved);
	}

	private async checkExistingBooking(
		{ patient_id, doctor_id }: CreateAppointmentRequest,
		key: string,
		abortSignal: AbortSignal,
	) {
		let appointments: Appointment[];
		try {
			appointments = await this.client.getAppointments(
				{ patient_id, doctor_id, status: 'scheduled' },
				abortSignal,
			);
		} catch {
			throw new llm.ToolError('The appointment lookup failed. The booking is still unconfirmed.');
		}

		const saved = appointments.find(
			(visit) => visit.status === 'scheduled' && bookingKey(visit) === key,
		);

		if (!saved) {
			throw new llm.ToolError(
				'No matching appointment is visible yet. The booking is still unconfirmed.',
			);
		}

		return { ...this.localTimes(saved), already_scheduled: true };
	}

	private patientId() {
		if (!this.currentPatient) {
			throw new llm.ToolError('Select the current patient with getPatient or addPatient first.');
		}

		return this.currentPatient.id;
	}

	private async ownAppointment(id: string) {
		const appointments = await this.client.getAppointments({ patient_id: this.patientId() });
		const appointment = appointments.find((a) => a.id === id);

		if (!appointment) {
			throw new llm.ToolError(
				'Appointment not found for the current patient. Refresh their appointment list and clarify the visit.',
			);
		}

		return appointment;
	}

	private busyTimes(appointments: Awaited<ReturnType<ClinicClient['getAppointments']>>) {
		return appointments.map(({ doctor_id, starts_at, ends_at }) =>
			this.localTimes({ doctor_id, starts_at, ends_at }),
		);
	}

	private localTimes<T extends { starts_at: string; ends_at: string }>(appointment: T) {
		const format = new Intl.DateTimeFormat('en-GB', {
			timeZone: clinicTimeZone,
			dateStyle: 'medium',
			timeStyle: 'short',
		});

		return {
			...appointment,
			time_zone: clinicTimeZone,
			starts_at_local: format.format(new Date(appointment.starts_at)),
			ends_at_local: format.format(new Date(appointment.ends_at)),
		};
	}
}
