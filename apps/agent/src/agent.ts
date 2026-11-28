import { Agent, type llm } from '@livekit/agents';
import type { ClinicClient } from './clinic/clinic.client.ts';
import { createLLM } from './models.ts';
import { instructions } from './prompts.ts';
import { registerTools } from './tools.ts';

export function createAgent(options: { client?: ClinicClient; llm?: llm.LLM } = {}) {
	return Agent.create({
		instructions: instructions(),
		llm: options.llm ?? createLLM(),
		tools: registerTools(options.client),
	});
}
