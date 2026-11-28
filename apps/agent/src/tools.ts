import ClinicTools from './clinic/clinic.tools.ts';
import type { ClinicClient } from './clinic/clinic.client.ts';

export function registerTools(client?: ClinicClient) {
	const clinicTools = new ClinicTools(client);

	return [...clinicTools.register()];
}
