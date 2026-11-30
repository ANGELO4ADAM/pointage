# Guide Express (2 min) — Activer la Connexion Google Drive 1-Clic (OAuth 2.0)

Ce guide explique comment activer l'inscription **« Créer mon profil via Google Drive »** pour que **chaque personne qui télécharge l'application** dispose automatiquement de sa propre base de données personnelle (`Pointage_Prudhommes/`) dans **son propre Google Drive** :

```
Google Drive personnel de l'utilisateur
└── Pointage_Prudhommes/
    ├── profil_utilisateur.json   ← Identité, employeur, contrat, GPS
    ├── pointage.csv              ← Registre horodaté scellé SHA-256
    ├── pointage.csv.sha256       ← Empreinte globale
    ├── certificat_scellement.json
    └── preuves_photos/           ← Photos & pièces jointes PDF
```

- **Coût** : **0 €/mois** (aucun serveur, aucune base centrale).
- **Confidentialité RGPD maximale** : scope minimal `https://www.googleapis.com/auth/drive.file` — l'application ne voit **que** les fichiers qu'elle crée elle-même et jamais le reste du Drive de l'utilisateur.
- **Changement de téléphone** : dès qu'un utilisateur se reconnecte sur un nouvel appareil, l'application détecte son dossier `Pointage_Prudhommes/` et propose la restauration en 1 clic.

---

## Étape 1 — Créer le projet Google Cloud (gratuit)

1. Ouvrez **[console.cloud.google.com](https://console.cloud.google.com/)** avec votre compte Google.
2. En haut, cliquez sur **Sélectionner un projet → Nouveau projet**, nommez-le par exemple `Pointage Prudhommes`, puis cliquez sur **Créer**.

## Étape 2 — Activer l'API Google Drive

1. Dans le menu de gauche : **API et services → Bibliothèque**.
2. Recherchez **`Google Drive API`** et cliquez sur **Activer**.

## Étape 3 — Configurer l'écran de consentement OAuth

1. Allez dans **API et services → Écran de consentement OAuth** (ou *Google Auth Platform → Branding / Audience*).
2. Choisissez **Externe** → **Créer**.
3. Renseignez :
   - **Nom de l'application** : `Pointage Prud'hommes`
   - **E-mail d'assistance utilisateur** : votre adresse Gmail
4. Dans **Champs d'application (Scopes)**, ajoutez uniquement :
   - `https://www.googleapis.com/auth/drive.file` *(non sensible, validation rapide)*
   - `openid`, `email`, `profile`
5. Enregistrez. *(En mode Test, ajoutez les adresses Gmail de vos testeurs ; passez en **Production** quand vous souhaitez ouvrir l'app au grand public.)*

## Étape 4 — Créer l'ID Client OAuth 2.0

1. Allez dans **API et services → Identifiants → + Créer des identifiants → ID client OAuth**.
2. Type d'application : **Application Web**.
3. Dans **Origines JavaScript autorisées**, ajoutez les origines utilisées par votre build :
   - `http://localhost` *(Capacitor Android / développement)*
   - `https://localhost` *(Capacitor Android HTTPS)*
   - `http://localhost:5173` *(Vite dev server)*
   - *(et votre domaine web si vous hébergez une version PWA, ex. `https://mon-domaine.fr`)*
4. Cliquez sur **Créer** et copiez l'**ID client** généré :
   ```text
   123456789012-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx.apps.googleusercontent.com
   ```

---

## Étape 5 — Intégrer l'ID Client dans l'application

### Option A — Pré-configuré dans l'APK / Build (recommandé pour diffusion)
Créez un fichier `.env.local` (non versionné dans Git) dans `mobile-app/` :

```env
VITE_GOOGLE_CLIENT_ID=123456789012-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx.apps.googleusercontent.com
```

Puis recompilez (`npm run build` et `npm run cap:sync`).
> **Résultat** : dès qu'une personne télécharge l'APK, elle n'a rien à saisir — elle clique simplement sur **« 🔐 Connecter mon Google Drive & Créer ma base »** !

### Option B — Saisie directe dans l'application
Ouvrez **Dossier → 🚀 Assistant Google Drive** (ou le premier lancement) et collez directement votre Client ID dans le champ **🔑 ID Client Google OAuth 2.0**.

---

## Note de sécurité
- Un **Client ID OAuth Web** est un identifiant public (jamais de *Client Secret* dans une application mobile).
- Les jetons d'accès temporaires de chaque utilisateur restent strictement stockés dans le coffre IndexedDB local de son téléphone et ne sont **jamais** exportés dans `profil_utilisateur.json`.
- L'ancien mode **Pont Google Apps Script** reste 100 % fonctionnel en parallèle dans **Dossier → ⚙️ Configuration avancée Apps Script**.
