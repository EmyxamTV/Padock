# SixM dans Padock — Dokploy

Ce profil crée une **nouvelle instance [sixm.win](https://sixm.win/docs/hosting-pterodactyl/)** sur Linux x86-64. Il ne convertit pas un monde [FasterMP](https://github.com/traidy2222/FasterMP) (anciennement traidy2222/sixm, UDP 30120). Si vous avez un fichier `sixm-server.exe`, des sauvegardes `sixm-server.saves` et un `server.toml` avec `min_build`, vérifiez le projet avant de démarrer. Ne montez pas le dossier personnel de l’hôte dans Padock.

## Installation

1. Déployez la même version du panel et de l’agent. Avec Dokploy, utilisez `compose.dokploy.yaml`. Pour un agent séparé, indiquez dans `PADOCK_HOST_SERVERS_DIR` le chemin **sur l’hôte Docker** si le volume de l’agent est monté sous un autre chemin. Le Compose fourni le transmet déjà.
2. Sur le nœud, autorisez la récupération de l’image `ghcr.io/pelican-eggs/yolks:ubuntu` et les téléchargements HTTPS depuis `downloads.sixm.win`. L’image est celle du [profil SixM](https://downloads.sixm.win/server/egg-sixm.json). Un agent peut la remplacer avec `PADOCK_SIXM_IMAGE` (Ubuntu 24.04 x64 avec Bash, curl, certificats CA, OpenSSL 3, tar, gzip et sha256sum).
3. Dans **Nœuds**, ajoutez une allocation libre, de préférence **30122 TCP**. Rendez le port attribué joignable sur les pare-feu de l’hôte et de l’hébergeur. Il s’agit du port du jeu, pas du domaine HTTP de Dokploy ni de la passerelle Minecraft.
4. Cliquez sur **Créer un serveur → SixM**. Choisissez le propriétaire, le nœud, les ressources et le port. Le statut de l’opération indique la création du conteneur. Démarrez ensuite l’instance pour télécharger la distribution Linux et vérifier ses sommes SHA-256. En cas d’échec, consultez la console.
5. Dans le lanceur SixM, ouvrez **Saved Servers → Direct connect**. Entrez le nom DNS direct ou l’IP du nœud, le port attribué et l’empreinte publique `sha256/…` affichée dans la console ou dans `sixm-data/JOIN.txt`. Si le panel utilise un proxy web, son domaine ne pointe pas forcément directement vers le nœud.

## Conservation des données

Le répertoire `sixm-server/` contient le logiciel, `sixm-data/` contient la configuration, le monde et l’identité TLS. Arrêtez le serveur avant une sauvegarde cohérente. Gardez les sauvegardes et les clés privées confidentielles. Limitez les droits fichiers et SFTP. La réparation du conteneur conserve le volume et ne met pas à jour une distribution existante. Les mises à jour automatiques sont désactivées.

## Vérification locale

`npm run test:sixm` compile le projet, teste l’API avec un agent simulé et vérifie les options Docker, la console et la réparation avec un moteur simulé. Pour valider le déploiement, contrôlez le démarrage puis la reconnexion avec la même empreinte TLS après un redémarrage réel.
