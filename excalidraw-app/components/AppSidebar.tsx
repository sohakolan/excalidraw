import {
  DefaultSidebar,
  Sidebar,
  THEME,
  useExcalidrawAPI,
} from "@excalidraw/excalidraw";
import { FilledButton } from "@excalidraw/excalidraw/components/FilledButton";
import {
  file,
  pencilIcon,
  PlusIcon,
  save,
  TrashIcon,
} from "@excalidraw/excalidraw/components/icons";
import { useUIAppState } from "@excalidraw/excalidraw/context/ui-appState";
import clsx from "clsx";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import * as Server from "../data/serverDrawings";

import "./AppSidebar.scss";

import type { ServerDrawing } from "../data/serverDrawings";

export const DRAWINGS_TAB = "drawings";

const relativeTime = new Intl.RelativeTimeFormat("fr", { numeric: "auto" });
const STEPS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["week", 7 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
];

const formatRelative = (ts: number) => {
  const seconds = (ts - Date.now()) / 1000;
  for (const [unit, size] of STEPS) {
    if (Math.abs(seconds) >= size) {
      return relativeTime.format(Math.round(seconds / size), unit);
    }
  }
  return "à l'instant";
};

const formatFull = (ts: number) =>
  new Date(ts).toLocaleString("fr-FR", {
    dateStyle: "long",
    timeStyle: "short",
  });

const useServer = () => ({
  loggedIn: useSyncExternalStore(Server.subscribe, Server.isLoggedIn),
  drawings: useSyncExternalStore(Server.subscribe, Server.getDrawings),
  current: useSyncExternalStore(Server.subscribe, Server.getCurrent),
  status: useSyncExternalStore(Server.subscribe, Server.getStatus),
});

// re-render every minute so "il y a 2 min" stays true
const useNow = () => {
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 60_000);
    return () => clearInterval(id);
  }, []);
};

const statusText = (status: Server.SaveStatus) => {
  switch (status.state) {
    case "saving":
      return "Enregistrement…";
    case "saved":
      return "Enregistré";
    case "error":
      return status.message;
    default:
      return null;
  }
};

const LoginForm = () => {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  return (
    <form
      className="drawings-login"
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        setError("");
        try {
          await Server.login(password);
        } catch (e: any) {
          setError(e.message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <p>Connecte-toi pour retrouver tes dessins enregistrés sur le serveur.</p>
      <input
        className="drawings-input"
        type="password"
        placeholder="Mot de passe"
        autoComplete="current-password"
        autoFocus
        value={password}
        onChange={(event) => setPassword(event.target.value)}
      />
      {error && <p className="drawings-error">{error}</p>}
      <button
        type="submit"
        className="drawings-primary"
        disabled={!password || busy}
      >
        {busy ? "Connexion…" : "Se connecter"}
      </button>
    </form>
  );
};

const DrawingCard = ({
  drawing,
  isCurrent,
  status,
  onError,
}: {
  drawing: ServerDrawing;
  isCurrent: boolean;
  status: Server.SaveStatus;
  onError: (message: string) => void;
}) => {
  const excalidrawAPI = useExcalidrawAPI();
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(drawing.name);

  const run = (action: () => Promise<unknown>) =>
    action().catch((e: any) => onError(e.message));

  const commitRename = () => {
    setRenaming(false);
    const next = name.trim();
    if (next && next !== drawing.name) {
      run(() => Server.renameDrawing(drawing.id, next));
    } else {
      setName(drawing.name);
    }
  };

  const open = () => {
    if (excalidrawAPI && !renaming) {
      run(() => Server.openDrawing(excalidrawAPI, drawing.id));
    }
  };

  return (
    <li
      className={clsx("drawing-card", { "is-current": isCurrent })}
      title={`Modifié le ${formatFull(drawing.updatedAt)}`}
    >
      <button
        type="button"
        className="drawing-card__preview"
        onClick={open}
        aria-label={`Ouvrir ${drawing.name}`}
      >
        {drawing.thumbnail ? (
          <img src={drawing.thumbnail} alt="" draggable={false} />
        ) : (
          <span className="drawing-card__empty">Vide</span>
        )}
      </button>
      <div className="drawing-card__info">
        {renaming ? (
          <input
            className="drawings-input drawing-card__rename"
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            onBlur={commitRename}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Enter") {
                commitRename();
              } else if (event.key === "Escape") {
                setName(drawing.name);
                setRenaming(false);
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="drawing-card__name"
            onClick={open}
            onDoubleClick={() => setRenaming(true)}
          >
            {drawing.name}
          </button>
        )}
        <span className="drawing-card__meta">
          {isCurrent && statusText(status) ? (
            <span
              className={clsx({
                "drawings-error": status.state === "error",
              })}
            >
              {statusText(status)}
            </span>
          ) : (
            formatRelative(drawing.updatedAt)
          )}
        </span>
      </div>
      <div className="drawing-card__actions">
        <button
          type="button"
          title="Renommer"
          aria-label="Renommer"
          onClick={() => setRenaming(true)}
        >
          {pencilIcon}
        </button>
        <button
          type="button"
          title="Supprimer"
          aria-label="Supprimer"
          className="is-danger"
          onClick={() => {
            if (window.confirm(`Supprimer « ${drawing.name} » ?`)) {
              run(() => Server.deleteDrawing(drawing.id));
            }
          }}
        >
          {TrashIcon}
        </button>
      </div>
    </li>
  );
};

const DrawingsPanel = () => {
  const excalidrawAPI = useExcalidrawAPI();
  const { loggedIn, drawings, current, status } = useServer();
  const { theme } = useUIAppState();
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  useNow();

  useEffect(() => {
    if (loggedIn) {
      Server.refreshDrawings().catch((e) => setError(e.message));
    }
  }, [loggedIn]);

  useEffect(() => {
    searchRef.current?.focus();
  }, [loggedIn]);

  if (!loggedIn) {
    return <LoginForm />;
  }

  const run = (action: () => Promise<unknown>) => {
    setError("");
    action().catch((e: any) => setError(e.message));
  };

  const hasUnsavedCanvas =
    !current && !!excalidrawAPI?.getSceneElements().length;

  const q = query.trim().toLowerCase();
  const visible = (drawings || []).filter((d) =>
    d.name.toLowerCase().includes(q),
  );

  return (
    <div
      className={clsx("drawings-panel", {
        "is-dark": theme === THEME.DARK,
      })}
    >
      <div className="drawings-toolbar">
        <input
          ref={searchRef}
          className="drawings-input"
          type="search"
          placeholder="Rechercher un dessin"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Enter" && visible[0] && excalidrawAPI) {
              const first = visible[0];
              run(() => Server.openDrawing(excalidrawAPI, first.id));
            }
          }}
        />
        <button
          type="button"
          className="drawings-icon-button"
          title="Nouveau dessin"
          aria-label="Nouveau dessin"
          onClick={() => {
            if (
              excalidrawAPI &&
              (!hasUnsavedCanvas ||
                window.confirm(
                  "Le dessin actuel n'est pas enregistré et sera effacé. Continuer ?",
                ))
            ) {
              run(() => Server.createDrawing(excalidrawAPI));
            }
          }}
        >
          {PlusIcon}
        </button>
      </div>

      {hasUnsavedCanvas && excalidrawAPI && (
        <div className="drawings-unsaved">
          <span>Ce dessin n'est pas enregistré.</span>
          <FilledButton
            size="medium"
            icon={save}
            label="Enregistrer"
            onClick={() => run(() => Server.saveCurrentAs(excalidrawAPI))}
          />
        </div>
      )}

      {error && <p className="drawings-error">{error}</p>}

      {drawings === null ? (
        <p className="drawings-hint">Chargement…</p>
      ) : visible.length === 0 ? (
        <div className="drawings-hint">
          {file}
          <span>
            {q ? "Aucun dessin ne correspond." : "Aucun dessin enregistré."}
          </span>
        </div>
      ) : (
        <ul className="drawings-list">
          {visible.map((drawing) => (
            <DrawingCard
              key={drawing.id}
              drawing={drawing}
              isCurrent={drawing.id === current?.id}
              status={status}
              onError={setError}
            />
          ))}
        </ul>
      )}

      <div className="drawings-footer">
        <span>⌘K pour ouvrir ce panneau</span>
        <button type="button" onClick={Server.logout}>
          Se déconnecter
        </button>
      </div>
    </div>
  );
};

export const AppSidebar = () => {
  const { openSidebar } = useUIAppState();

  return (
    <DefaultSidebar>
      <DefaultSidebar.TabTriggers>
        <Sidebar.TabTrigger
          tab={DRAWINGS_TAB}
          title="Mes dessins (⌘K)"
          style={{ opacity: openSidebar?.tab === DRAWINGS_TAB ? 1 : 0.4 }}
        >
          {file}
        </Sidebar.TabTrigger>
      </DefaultSidebar.TabTriggers>
      <Sidebar.Tab tab={DRAWINGS_TAB}>
        <DrawingsPanel />
      </Sidebar.Tab>
    </DefaultSidebar>
  );
};
