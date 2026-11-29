// SPDX-License-Identifier: AGPL-3.0-or-later

import {avcCodecString, scanAnnexB} from '@app/features/ps5/PsRemoteMedia';
import {describe, expect, it} from 'vitest';

describe('scanAnnexB', () => {
	it('finds SPS, PPS and IDR NAL units with 3- and 4-byte start codes', () => {
		const data = new Uint8Array([
			0,
			0,
			0,
			1,
			0x67,
			0x64,
			0x00,
			0x28,
			0xac, // SPS (High, level 4.0)
			0,
			0,
			1,
			0x68,
			0xee,
			0x3c, // PPS
			0,
			0,
			0,
			1,
			0x65,
			0x88,
			0x84, // IDR slice
		]);
		const {types, sps} = scanAnnexB(data);
		expect([...types].sort()).toEqual([5, 7, 8]);
		expect(sps && avcCodecString(sps)).toBe('avc1.640028');
	});

	it('reports a delta frame without SPS', () => {
		const {types, sps} = scanAnnexB(new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, 0x02]));
		expect([...types]).toEqual([1]);
		expect(sps).toBeNull();
	});
});
