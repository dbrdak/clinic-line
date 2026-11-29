import { cli, defineAgent, ServerOptions, voice, type JobContext } from '@livekit/agents';
import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { createAgent } from '../src/agent.ts';
import { simulationClinic } from './simulation.fixture.ts';

dotenv.config({ path: '.env.local', quiet: true });

const clinics = new WeakMap<JobContext, ReturnType<typeof simulationClinic>>();

export default defineAgent({
	entry: async (ctx) => {
		const simulation = ctx.simulationContext();

		if (!simulation) {
			throw new Error('This entrypoint only accepts LiveKit Agent Simulations.');
		}

		const clinic = simulationClinic(simulation.userdata());
		clinics.set(ctx, clinic);

		const session = new voice.AgentSession();
		await session.start({
			agent: createAgent({ client: clinic.client }),
			room: ctx.room,
			record: true,
		});
		await ctx.connect();
		session.generateReply({
			instructions: 'Greet briefly as Klara in Polish and ask how you can help with appointments.',
		});
	},
	onSimulationEnd: (ctx) => {
		const clinic = clinics.get(ctx.jobContext);

		if (!clinic) {
			ctx.fail('The clinic fixture was not initialized.');

			return;
		}

		const error = clinic.finalStateError();

		if (error) {
			ctx.fail(error);
		}
	},
});

cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url) }));
