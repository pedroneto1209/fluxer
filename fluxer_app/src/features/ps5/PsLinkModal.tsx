// SPDX-License-Identifier: AGPL-3.0-or-later

// One-time setup: find the PS5 on this PC's network, sign in to PSN (only to read the account
// id the console asks for), then type the 8-digit code from the PS5's "Link Device" screen.

import * as Modal from '@app/features/app/components/dialogs/Modal';
import PsRemoteStore, {getPsRemoteApi} from '@app/features/ps5/PsRemoteStore';
import {Button} from '@app/features/ui/button/Button';
import * as ModalCommands from '@app/features/ui/commands/ModalCommands';
import * as ToastCommands from '@app/features/ui/commands/ToastCommands';
import {Input} from '@app/features/ui/components/form/FormInput';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useCallback, useEffect, useState} from 'react';

export function openPsLinkModal(): void {
	PsRemoteStore.openLink();
	ModalCommands.push(ModalCommands.modal(() => <PsLinkModal />));
}

const PsLinkModal: React.FC = observer(() => {
	const store = PsRemoteStore;
	const [pin, setPin] = useState('');
	const close = useCallback(() => {
		store.closeLink();
		ModalCommands.pop();
	}, [store]);
	useEffect(() => () => store.closeLink(), [store]);

	const sendLog = async () => {
		const sent = await store.uploadLog('manual: user pressed "Enviar log"');
		if (sent) ToastCommands.success('Log enviado. Obrigado!');
		else ToastCommands.error('Não deu para enviar o log. Use "Abrir pasta do log" e mande o arquivo.');
	};

	let body: React.ReactNode = null;
	let footer: React.ReactNode = null;
	switch (store.linkStep) {
		case 'searching':
			body = <Modal.Description>Procurando o PS5 na sua rede…</Modal.Description>;
			break;
		case 'pick':
			body = (
				<>
					<Modal.Description>
						O PS5 precisa estar ligado (ou em modo de repouso) e na mesma rede deste PC. De preferência com cabo.
					</Modal.Description>
					{store.hosts.map((host) => (
						<Button
							key={host.hostId || host.address}
							variant="secondary"
							onClick={() => store.pickHost(host)}
							data-flx="ps5.link-modal.button.host"
						>
							{`${host.name || 'PS5'} (${host.address})${host.state === 'standby' ? ' — em repouso' : ''}`}
						</Button>
					))}
				</>
			);
			footer = (
				<Button variant="secondary" onClick={() => void store.search()} data-flx="ps5.link-modal.button.search">
					Procurar de novo
				</Button>
			);
			break;
		case 'signIn':
			body = (
				<Modal.Description>
					Entre na sua conta da PlayStation Network. O app só lê o número da sua conta, que o PS5 pede para vincular;
					nada fica salvo além disso, e tudo fica só neste PC.
				</Modal.Description>
			);
			footer = (
				<Button onClick={() => void store.signIn()} data-flx="ps5.link-modal.button.sign-in">
					Entrar na PSN
				</Button>
			);
			break;
		case 'pin':
		case 'linking':
			body = (
				<>
					<Modal.Description>
						No PS5, abra Configurações → Sistema → Reprodução Remota → Vincular dispositivo e digite aqui o código de 8
						números que aparece na TV.
					</Modal.Description>
					<Input
						label="Código"
						value={pin}
						inputMode="numeric"
						maxLength={9}
						autoFocus
						onChange={(event: React.ChangeEvent<HTMLInputElement>) => setPin(event.target.value)}
						data-flx="ps5.link-modal.input.pin"
					/>
				</>
			);
			footer = (
				<Button
					onClick={() => void store.link(pin)}
					disabled={store.linkStep === 'linking' || pin.replace(/\D/g, '').length !== 8}
					data-flx="ps5.link-modal.button.link"
				>
					{store.linkStep === 'linking' ? 'Vinculando…' : 'Vincular'}
				</Button>
			);
			break;
		case 'done':
			body = (
				<Modal.Description>
					{`${store.linkedConsole?.name ?? 'PS5'} vinculado! Confira se a Reprodução Remota está ativada no PS5 (Configurações → Sistema → Reprodução Remota) e depois é só clicar no botão do PS5 na call para transmitir.`}
				</Modal.Description>
			);
			footer = (
				<Button onClick={close} data-flx="ps5.link-modal.button.done">
					Pronto
				</Button>
			);
			break;
		default:
			break;
	}

	return (
		<Modal.Root size="small" onClose={close} data-flx="ps5.link-modal.root">
			<Modal.Header title="Vincular o PS5" onClose={close} data-flx="ps5.link-modal.header" />
			<Modal.Content data-flx="ps5.link-modal.content">
				<Modal.ContentLayout data-flx="ps5.link-modal.layout">
					{body}
					{store.linkError ? (
						<Modal.Description data-flx="ps5.link-modal.error">{`⚠️ ${store.linkError}`}</Modal.Description>
					) : null}
				</Modal.ContentLayout>
			</Modal.Content>
			<Modal.Footer data-flx="ps5.link-modal.footer">
				<Button variant="secondary" onClick={() => void sendLog()} data-flx="ps5.link-modal.button.send-log">
					Enviar log
				</Button>
				<Button
					variant="secondary"
					onClick={() => void getPsRemoteApi()?.showLogFile()}
					data-flx="ps5.link-modal.button.show-log"
				>
					Abrir pasta do log
				</Button>
				{footer}
			</Modal.Footer>
		</Modal.Root>
	);
});
