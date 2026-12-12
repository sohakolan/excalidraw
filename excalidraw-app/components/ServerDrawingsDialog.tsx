import { Dialog } from "@excalidraw/excalidraw/components/Dialog";
import { FilledButton } from "@excalidraw/excalidraw/components/FilledButton";
import { TextField } from "@excalidraw/excalidraw/components/TextField";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import * as Server from "../data/serverDrawings";

import "./ServerDrawingsDialog.scss";

import type { ServerDrawing } from "../data/serverDrawings";

const formatDate = (ts: number) =>
  new Date(ts).toLocaleString("fr-FR", {
    dateStyle: "short",
    timeStyle: "short",
  });

export const useServerDrawingState = () => {
  const current = useSyncExternalStore(Server.subscribe, Server.getCurrent);
  const status = useSyncExternalStore(Server.subscribe, Server.getStatus);
  return { current, status };
};

const statusLabel = (status: Server.SaveStatus) => {
  switch (status.state) {
    case "saving":
      return "Sauvegarde…";
    case "saved":
      return `Sauvegardé ${formatDate(status.at)}`;
    case "error":
      return `Erreur : ${status.message}`;
    default:
      return "";
  }
};

const LoginForm = ({ onLoggedIn }: { onLoggedIn: () => void }) => {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");

  const submit = async () => {
    setError("");
    try {
      await Server.login(password);
      onLoggedIn();
    } catch (e: any) {
      setError(e.message);
    }
  };

  return (
    <form
      className="ServerDrawings__login"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <label className="ServerDrawings__label">
        Mot de passe
        <input
          className="ServerDrawings__input"
          type="password"
          autoFocus
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
      </label>
      {error && <p className="ServerDrawings__error">{error}</p>}
      <FilledButton label="Se connecter" onClick={submit} />
    </form>
  );
};

export const ServerDrawingsDialog = ({
  excalidrawAPI,
  onClose,
}: {
  excalidrawAPI: ExcalidrawImperativeAPI;
  onClose: () => void;
}) => {
  const { current, status } = useServerDrawingState();
  const [loggedIn, setLoggedIn] = useState(Server.hasPassword());
  const [drawings, setDrawings] = useState<ServerDrawing[] | null>(null);
  const [newName, setNewName] = useState("");
  const [error, setError] = useState("");

  const run = useCallback(async (action: () => Promise<unknown>) => {
    setError("");
    try {
      await action();
    } catch (e: any) {
      if (e instanceof Server.UnauthorizedError) {
        Server.logout();
        setLoggedIn(false);
      }
      setError(e.message);
    }
  }, []);

  const refresh = useCallback(
    () => run(async () => setDrawings(await Server.listDrawings())),
    [run],
  );

  useEffect(() => {
    if (loggedIn) {
      refresh();
    }
  }, [loggedIn, refresh]);

  if (!loggedIn) {
    return (
      <Dialog onCloseRequest={onClose} title="Mes dessins" size="small">
        <LoginForm onLoggedIn={() => setLoggedIn(true)} />
      </Dialog>
    );
  }

  const name = newName.trim();

  return (
    <Dialog onCloseRequest={onClose} title="Mes dessins" size="regular">
      <div className="ServerDrawings">
        <div className="ServerDrawings__current">
          {current ? (
            <>
              Dessin ouvert : <strong>{current.name}</strong>
              <span className="ServerDrawings__status">
                {statusLabel(status)}
              </span>
            </>
          ) : (
            "Le dessin actuel n'est pas sauvegardé sur le serveur."
          )}
        </div>

        <div className="ServerDrawings__create">
          <TextField
            placeholder="Nom du dessin"
            value={newName}
            onChange={setNewName}
            fullWidth
          />
          <FilledButton
            label="Enregistrer le dessin actuel"
            disabled={!name}
            onClick={() =>
              run(async () => {
                await Server.saveCurrentAs(excalidrawAPI, name);
                setNewName("");
                await refresh();
              })
            }
          />
          <FilledButton
            label="Nouveau dessin vide"
            variant="outlined"
            disabled={!name}
            onClick={() =>
              run(async () => {
                await Server.createDrawing(excalidrawAPI, name);
                setNewName("");
                onClose();
              })
            }
          />
        </div>

        {error && <p className="ServerDrawings__error">{error}</p>}

        <ul className="ServerDrawings__list">
          {drawings?.length === 0 && <li>Aucun dessin sauvegardé.</li>}
          {drawings?.map((d) => (
            <li
              key={d.id}
              className={d.id === current?.id ? "is-current" : undefined}
            >
              <div className="ServerDrawings__name">
                <strong>{d.name}</strong>
                <span>{formatDate(d.updatedAt)}</span>
              </div>
              <div className="ServerDrawings__actions">
                <FilledButton
                  label="Ouvrir"
                  size="medium"
                  onClick={() =>
                    run(async () => {
                      await Server.openDrawing(excalidrawAPI, d.id);
                      onClose();
                    })
                  }
                />
                <FilledButton
                  label="Renommer"
                  size="medium"
                  variant="outlined"
                  onClick={() => {
                    const next = window.prompt("Nouveau nom", d.name)?.trim();
                    if (next) {
                      run(async () => {
                        await Server.renameDrawing(d.id, next);
                        await refresh();
                      });
                    }
                  }}
                />
                <FilledButton
                  label="Supprimer"
                  size="medium"
                  variant="outlined"
                  color="danger"
                  onClick={() => {
                    if (window.confirm(`Supprimer « ${d.name} » ?`)) {
                      run(async () => {
                        await Server.deleteDrawing(d.id);
                        await refresh();
                      });
                    }
                  }}
                />
              </div>
            </li>
          ))}
        </ul>

        <div className="ServerDrawings__footer">
          {current && (
            <FilledButton
              label="Détacher le dessin actuel"
              variant="outlined"
              size="medium"
              onClick={() => run(Server.detach)}
            />
          )}
          <FilledButton
            label="Se déconnecter"
            variant="outlined"
            size="medium"
            onClick={() => {
              Server.logout();
              setLoggedIn(false);
            }}
          />
        </div>
      </div>
    </Dialog>
  );
};
