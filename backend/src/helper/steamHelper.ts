// Vérifie un ticket de session Steam (obtenu côté client via
// Steam.getAuthSessionTicket() dans GodotSteam) auprès de l'API Web Steamworks.
// Documentation : https://partner.steamgames.com/doc/webapi/ISteamUserAuth
//
// Utilise l'AppID de test 480 (Spacewar) : Valve permet à ce domaine public
// de vérifier des tickets pour cet AppID avec une simple clé Web API
// personnelle (steamcommunity.com/dev/apikey), sans accès Steamworks
// Partner. Le domaine partner.steam-api.com, lui, exige une vraie clé
// Publisher/Partner Group — inutilisable avec une clé personnelle (403).
//
// /!\ LIMITE DE SÉCURITÉ CONNUE, à lever au passage sur l'AppID réel (5052390)
// avec une clé Publisher. Tant qu'on vérifie les tickets pour l'AppID 480 :
//   - la vérification ne prouve pas la possession de Wyrdane (480 est public,
//     n'importe quel compte Steam peut donc créer un compte joueur) ;
//   - un ticket de session émis pour l'AppID 480 par un AUTRE programme est
//     accepté ici. Un tiers qui collecte les tickets 480 de ses propres
//     utilisateurs (beaucoup de jeux en développement utilisent cet AppID)
//     pourrait les rejouer contre cette API et prendre la main sur les comptes
//     Wyrdane correspondants ;
//   - les bans VAC/éditeur rendus par Steam ne concernent pas notre app, donc
//     un bannissement Wyrdane crédible est impossible.
// Le passage à `STEAM_APP_ID=5052390` + clé Publisher ferme les trois d'un coup,
// sans autre changement de code : d'où l'avertissement de démarrage ci-dessous,
// pour que cet état provisoire ne s'oublie pas en production.

interface AuthenticateUserTicketResponse {
  response?: {
    params?: {
      result: string;
      steamid: string;
      ownersteamid: string;
      vacbanned: boolean;
      publisherbanned: boolean;
    };
    error?: {
      errorcode: number;
      errordesc: string;
    };
  };
}

// Préfixe reconnu uniquement en dev (voir DEV_SKIP_STEAM_VERIFY) : un ticket
// réel de GodotSteam est un buffer binaire hex-encodé, jamais sous cette forme.
const DEV_TICKET_PREFIX = "DEV:";

// AppID public de test (Spacewar). Voir l'en-tête de ce fichier : s'en servir
// en production est une faiblesse d'authentification assumée, mais elle doit
// rester visible plutôt que de se fondre dans la configuration.
const STEAM_TEST_APP_ID = "480";
// STEAM_APP_ID accepte plusieurs AppID séparés par une virgule : le jeu en
// boutique (5052390) et son Playtest (5078370) sont deux applications Steam
// distinctes, et un ticket de session n'est valide que pour l'AppID qui l'a
// émis. Avec une seule valeur, basculer le client sur le Playtest renvoyait
// 401 à tous ses joueurs (incident du 2026-12-15).
const steamAppIds = (): string[] =>
  (process.env.STEAM_APP_ID ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);

if (process.env.NODE_ENV === "production" && steamAppIds().includes(STEAM_TEST_APP_ID)) {
  console.warn(
    "⚠️  STEAM_APP_ID=480 (Spacewar) en production : les tickets de session ne " +
      "prouvent ni la possession du jeu ni leur provenance (voir l'en-tête de " +
      "steamHelper.ts). À remplacer par l'AppID 5052390 + clé Publisher.",
  );
}

const authenticateSteamTicket = async (ticket: string): Promise<string | null> => {
  // Bypass dev uniquement : AuthenticateUserTicket exige une clé Publisher
  // Web API (accès Steamworks Partner), qu'on n'a pas encore. Permet de tester
  // le flow ticket du client Godot sans elle. Jamais actif en production.
  if (
    process.env.NODE_ENV !== "production" &&
    process.env.DEV_SKIP_STEAM_VERIFY === "true" &&
    ticket.startsWith(DEV_TICKET_PREFIX)
  ) {
    console.warn("⚠️  DEV_SKIP_STEAM_VERIFY actif : ticket Steam non vérifié auprès de Steam (dev uniquement)");
    return ticket.slice(DEV_TICKET_PREFIX.length);
  }

  const { STEAM_WEB_API_KEY } = process.env;
  const appIds = steamAppIds();
  if (appIds.length === 0) {
    console.error("authenticateSteamTicket: STEAM_APP_ID absent de la configuration");
    return null;
  }

  // Un ticket ne vaut que pour l'AppID qui l'a emis, et rien dans la requête ne
  // dit lequel c'est : on essaie chaque AppID configuré jusqu'à ce que Steam en
  // valide un. Deux appels au pire (jeu + playtest), uniquement sur un échec.
  let params: NonNullable<AuthenticateUserTicketResponse["response"]>["params"];
  for (const appId of appIds) {
    const url = new URL(
      "https://api.steampowered.com/ISteamUserAuth/AuthenticateUserTicket/v1/",
    );
    url.searchParams.set("key", STEAM_WEB_API_KEY as string);
    url.searchParams.set("appid", appId);
    url.searchParams.set("ticket", ticket);

    const res = await fetch(url);
    const rawBody = await res.text();
    let data: AuthenticateUserTicketResponse;
    try {
      data = JSON.parse(rawBody) as AuthenticateUserTicketResponse;
    } catch {
      // Steam répond parfois en HTML (clé Publisher invalide/manquante, endpoint
      // injoignable) au lieu du JSON attendu : on log un message exploitable au
      // lieu de laisser planter sur un SyntaxError opaque à la fermeture du parse.
      console.error(
        `authenticateSteamTicket: réponse non-JSON de Steam (status ${res.status}) : ${rawBody.slice(0, 200)}`,
      );
      continue;
    }

    const candidate = data.response?.params;
    if (candidate && candidate.result === "OK") {
      params = candidate;
      break;
    }
  }

  if (!params) return null;
  if (params.vacbanned || params.publisherbanned) return null;
  // ownersteamid != steamid = le jeu est joué via le partage familial Steam.
  // Refusé par défaut : c'est le vecteur le plus simple pour multiplier les
  // comptes depuis une seule licence (farm de parrainages, collusion en classé).
  // C'est un arbitrage produit, pas une évidence technique : le partage familial
  // est une fonctionnalité légitime de Steam, et l'accepter écarterait de vrais
  // joueurs. D'où le réglage plutôt qu'une règle figée dans le code —
  // ALLOW_STEAM_FAMILY_SHARING=true le réautorise sans toucher au code.
  // Sans effet tant que STEAM_APP_ID vaut 480 : Spacewar étant gratuit pour
  // tous, ownersteamid y est toujours égal à steamid.
  const allowFamilySharing = process.env.ALLOW_STEAM_FAMILY_SHARING === "true";
  if (!allowFamilySharing && params.ownersteamid && params.ownersteamid !== params.steamid) {
    console.warn(
      `authenticateSteamTicket: ticket refusé (partage familial Steam, owner=${params.ownersteamid})`,
    );
    return null;
  }

  return params.steamid;
};

interface GetPlayerSummariesResponse {
  response?: {
    players?: { steamid: string; personaname: string }[];
  };
}

// Pseudo Steam affiché ("persona name"), récupéré via l'API Web publique —
// même clé personnelle que authenticateSteamTicket, pas besoin d'accès
// Steamworks Partner pour cet endpoint. Renvoie null (plutôt que de lever)
// en cas d'échec réseau/clé manquante : appelé à chaque login, ne doit
// jamais faire échouer la connexion elle-même.
const fetchSteamPersonaName = async (steamId: string): Promise<string | null> => {
  try {
    const { STEAM_WEB_API_KEY } = process.env;
    const url = new URL("https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/");
    url.searchParams.set("key", STEAM_WEB_API_KEY as string);
    url.searchParams.set("steamids", steamId);

    const res = await fetch(url);
    const data = (await res.json()) as GetPlayerSummariesResponse;
    return data.response?.players?.[0]?.personaname ?? null;
  } catch (error) {
    console.error("fetchSteamPersonaName failed", error);
    return null;
  }
};

export { authenticateSteamTicket, fetchSteamPersonaName };
