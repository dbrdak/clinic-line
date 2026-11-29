import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_API_CONNECT_OPTIONS, initializeLogger, llm, voice } from '@livekit/agents';
import { createAgent } from '../src/agent.ts';
import { booking, clinicFixture, patient, patientName, savedBooking } from './clinic.fixture.ts';

initializeLogger({ pretty: false, level: 'warn' });

class ScriptedStream extends llm.LLMStream {
	private readonly chunk: llm.ChatChunk;

	constructor(
		model: llm.LLM,
		options: ConstructorParameters<typeof llm.LLMStream>[1],
		chunk: llm.ChatChunk,
	) {
		super(model, options);
		this.chunk = chunk;
	}

	protected override run(): Promise<void> {
		this.queue.put(this.chunk);

		return Promise.resolve();
	}
}

class ScriptedLLM extends llm.LLM {
	private readonly script: llm.ChoiceDelta[];

	constructor(script: llm.ChoiceDelta[]) {
		super();
		this.script = script;
	}

	override label() {
		return 'ClinicLine scripted test model';
	}

	override chat({ chatCtx, toolCtx, connOptions }: Parameters<llm.LLM['chat']>[0]) {
		const delta = this.script.shift();
		ok(delta, 'Unexpected model generation');
		const options = { chatCtx, connOptions: connOptions ?? DEFAULT_API_CONNECT_OPTIONS };

		return new ScriptedStream(this, toolCtx === undefined ? options : { ...options, toolCtx }, {
			id: `script-${this.script.length}`,
			delta,
		});
	}
}

function toolCall(name: string, args: Parameters<llm.FunctionTool['execute']>[0]): llm.ChoiceDelta {
	return {
		role: 'assistant',
		toolCalls: [llm.FunctionCall.create({ callId: name, name, args: JSON.stringify(args) })],
	};
}

void test(
	'a text session executes real selection and booking tools and records their results',
	{ timeout: 10_000 },
	async (t) => {
		const clinic = clinicFixture(({ method, path }) => {
			if (method === 'POST' && path === '/api/appointments') {
				return Response.json(savedBooking);
			}

			return undefined;
		});
		const script: llm.ChoiceDelta[] = [
			toolCall('getPatient', patientName),
			{ role: 'assistant', content: 'I found your record.' },
			toolCall('bookAppointment', booking),
			{ role: 'assistant', content: 'The clinic saved your visit.' },
		];
		const model = new ScriptedLLM(script);
		const session = new voice.AgentSession();
		t.after(async () => {
			await session.close();
			await model.aclose();
		});
		await session.start({ agent: createAgent({ client: clinic.client, llm: model }) });

		const lookup = await session.run({ userInput: 'My name is Anna Żurawska.' }).wait();
		lookup.expect.nextEvent().isFunctionCall({ name: 'getPatient', args: patientName });
		const lookupOutput = lookup.expect.nextEvent().isFunctionCallOutput().event().item;
		strictEqual(lookupOutput.isError, false);
		deepStrictEqual(JSON.parse(lookupOutput.output), patient);
		lookup.expect.nextEvent().isMessage({ role: 'assistant' });
		lookup.expect.noMoreEvents();
		deepStrictEqual(clinic.writes(), []);

		const result = await session
			.run({ userInput: 'Please go ahead with the eleven o’clock slot.' })
			.wait();
		result.expect.nextEvent().isFunctionCall({ name: 'bookAppointment', args: booking });
		const bookedOutput = result.expect.nextEvent().isFunctionCallOutput().event().item;
		strictEqual(bookedOutput.isError, false);
		deepStrictEqual(JSON.parse(bookedOutput.output), {
			...savedBooking,
			time_zone: 'Europe/Warsaw',
			starts_at_local: '7 May 2030, 11:00',
			ends_at_local: '7 May 2030, 11:30',
		});
		result.expect.nextEvent().isMessage({ role: 'assistant' });
		result.expect.noMoreEvents();
		deepStrictEqual(clinic.writes(), [
			{
				method: 'POST',
				path: '/api/appointments',
				query: {},
				body: { ...booking, patient_id: patient.id },
			},
		]);
		deepStrictEqual(clinic.unexpected, []);
		deepStrictEqual(script, []);
	},
);
