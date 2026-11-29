// SPDX-License-Identifier: AGPL-3.0-or-later

import {avcCodecString, extractParameterSets, scanAnnexB} from '@app/features/ps5/PsRemoteMedia';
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

describe('extractParameterSets', () => {
	it('keeps only the SPS and PPS units, with their start codes', () => {
		const sps = [0, 0, 0, 1, 0x67, 0x4d, 0x40, 0x32, 0xaa];
		const pps = [0, 0, 1, 0x68, 0xee, 0x3c];
		const sei = [0, 0, 0, 1, 0x06, 0x05, 0x01];
		const idr = [0, 0, 0, 1, 0x65, 0x88, 0x84];
		const out = extractParameterSets(new Uint8Array([...sps, ...pps, ...sei, ...idr]));
		expect(out && [...out]).toEqual([...sps, ...pps]);
	});

	it('returns null for a frame without parameter sets', () => {
		expect(extractParameterSets(new Uint8Array([0, 0, 0, 1, 0x41, 0x9a]))).toBeNull();
	});
});
