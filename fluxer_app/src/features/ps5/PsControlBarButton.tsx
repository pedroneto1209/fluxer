// SPDX-License-Identifier: AGPL-3.0-or-later

// "PS5" button of the call control bar (Windows desktop app only). Click: link the PS5 the
// first time, then start / stop sharing it in this call. Right-click: link again, send log.

import {openPsLinkModal} from '@app/features/ps5/PsLinkModal';
import PsRemoteStore from '@app/features/ps5/PsRemoteStore';
import {FocusRingWrapper} from '@app/features/ui/components/FocusRingWrapper';
import MobileLayout from '@app/features/ui/state/MobileLayout';
import {Tooltip} from '@app/features/ui/tooltip/Tooltip';
import styles from '@app/features/voice/components/VoiceControlBar.module.css';
import MediaEngine from '@app/features/voice/engine/MediaEngineFacade';
import {GameControllerIcon} from '@phosphor-icons/react';
import {clsx} from 'clsx';
import {observer} from 'mobx-react-lite';
import {useEffect} from 'react';

export const PsControlBarButton = observer(function PsControlBarButton() {
	useEffect(() => {
		void PsRemoteStore.refresh();
	}, []);
	const room = MediaEngine.room;
	if (!room || MobileLayout.enabled || !PsRemoteStore.available) return null;

	const {phase, linkedConsole, statusText} = PsRemoteStore;
	const on = phase === 'starting' || phase === 'live';
	const label = !linkedConsole
		? 'Vincular seu PS5 para transmitir na call'
		: phase === 'live'
			? 'Parar de transmitir o PS5'
			: phase === 'starting'
				? `PS5: ${statusText || 'conectando…'} (clique para cancelar)`
				: phase === 'stopping'
					? 'Parando o PS5…'
					: `Transmitir o ${linkedConsole.name || 'PS5'} nesta call (botão direito: opções)`;
	const onClick = () => {
		if (!linkedConsole) openPsLinkModal();
		else if (phase === 'idle') void PsRemoteStore.start();
		else if (on) void PsRemoteStore.stop();
	};
	const onContextMenu = (event: React.MouseEvent) => {
		event.preventDefault();
		if (phase === 'idle') openPsLinkModal();
	};
	return (
		<div
			className={styles.buttonContainer}
			data-flx="voice.voice-control-bar.voice-control-bar-inner.button-container.ps5"
		>
			<Tooltip text={label} data-flx="voice.voice-control-bar.ps5-tooltip">
				<FocusRingWrapper
					focusRingOffset={-2}
					data-flx="voice.voice-control-bar.voice-control-bar-inner.focus-ring.ps5"
				>
					<button
						type="button"
						className={clsx(styles.button, on ? styles.buttonCameraOn : styles.buttonUnmuted)}
						aria-label={label}
						aria-pressed={on}
						disabled={phase === 'stopping'}
						onClick={onClick}
						onContextMenu={onContextMenu}
						data-flx="voice.voice-control-bar.voice-control-bar-inner.button.ps5"
					>
						<GameControllerIcon
							weight="fill"
							className={styles.icon}
							data-flx="voice.voice-control-bar.voice-control-bar-inner.icon.ps5"
						/>
					</button>
				</FocusRingWrapper>
			</Tooltip>
		</div>
	);
});
