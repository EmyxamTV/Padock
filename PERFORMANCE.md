# Création et performances des serveurs

## Protections intégrées

- Le panel exécute au maximum quatre opérations lourdes, avec une seule opération par nœud. Les transferts occupent les deux nœuds. Les autres opérations restent en file, sans consommer une tentative avant de démarrer.
- Les limites RAM/disque du nœud et les quotas du propriétaire sont revérifiés dans la transaction de création. Deux demandes simultanées ne peuvent plus chacune réserver la dernière capacité disponible.
- Les mesures CPU/RAM/réseau sont partagées pendant deux secondes entre les visiteurs. Les lectures simultanées du disque sont regroupées et leur résultat est conservé une minute.
- Les requêtes périodiques principales et les statistiques de la fiche serveur sont suspendues dans un onglet masqué. Une requête de statistiques lente ne provoque plus de requêtes concurrentes, et une réponse ancienne ne remplace plus les données d’une autre instance.
- Les nouveaux conteneurs Minecraft, SteamCMD et les installateurs SteamCMD utilisent une rotation des logs Docker : trois fichiers de 10 Mo. Cela ne limite pas les fichiers de logs écrits par le jeu dans `/data`.
- Les installateurs SteamCMD respectent les limites CPU et mémoire demandées pour le serveur.
- Un arrêt/redémarrage laisse 60 secondes au jeu avant que Docker le force à quitter. Le panel attend jusqu’à 90 secondes pour recevoir le résultat. L’arrêt forcé reste immédiat.

## Création

Le formulaire propose 200 % CPU pour Minecraft et Garry’s Mod, 400 % pour Rust et 7 Days to Die. Ce sont des points de départ modifiables, pas des ressources exclusives ni une garantie de TPS. 100 % correspond à un cœur logique.

Les recommandations SteamCMD incluent RAM, CPU et disque. Une configuration inférieure affiche un avertissement et un bouton pour réappliquer le profil. Les limites RAM/disque configurées sur le nœud bloquent la création si elles sont dépassées. La capacité matérielle remontée par l’agent reste indicative si aucune limite n’a été configurée.

Réservez une marge pour Linux, Docker, le panel, les sauvegardes et les autres services en réglant la capacité du nœud sous la capacité physique. Une allocation CPU élevée ne remplace pas un processeur rapide ; les mondes, mods, plugins et le nombre de joueurs influencent toujours les performances.

## Déploiement et serveurs existants

Redéployez le panel **et les agents**. Aucun serveur n’est automatiquement arrêté, redimensionné ou recréé par cette mise à jour. Les recommandations CPU s’appliquent seulement aux nouvelles configurations du formulaire.

Les caches, la file et les délais d’arrêt s’appliquent après redéploiement. La rotation des logs concerne les nouveaux conteneurs ; pour un conteneur Minecraft existant, sauvegardez, arrêtez-le puis utilisez la réparation du conteneur. Les recréations conservent un pilote de logs personnalisé autre que `json-file`.

Les tests locaux ne remplacent pas une mesure en production : vérifiez RAM, CPU, temps de démarrage, stabilité des sauvegardes et TPS sous une charge réelle avant d’augmenter le nombre d’instances.

## Validation

### Profils Minecraft

Le formulaire propose désormais un profil **Équilibré** par défaut pour les nouvelles instances Minecraft (hors jar personnalisé). L’API conserve le mode manuel par défaut pour ne pas modifier implicitement les intégrations existantes. **Charge réduite** et **Manuel** sont aussi disponibles. Aucun serveur existant n’est converti automatiquement.

Le calcul est effectué à la création, avec la version réellement résolue du modpack. Pour les serveurs existants, la section Configuration → Optimisation Minecraft affiche les valeurs proposées avant application ; le serveur doit être arrêté et sans opération en cours. Après un redimensionnement, réappliquez le profil pour recalculer les distances.

| Profil | Affichage | Simulation (1.18+ et versions annuelles 26+) |
| --- | --- | --- |
| Équilibré, Paper/Vanilla/Purpur avec au moins 4 Go et 200 % CPU | 8 chunks | 6 chunks |
| Équilibré, moddé ou ressources inférieures | 6 chunks | 4 chunks |
| Charge réduite | 5 chunks | 4 chunks |
| Manuel | Non imposée | Non imposée |

Les profils imposent les deux propriétés via l’environnement du conteneur à chaque démarrage. Les autres propriétés et fichiers de mods ne sont pas modifiés. Une version ancienne ou non reconnue ne reçoit pas de réglage `simulation-distance`. Les jars personnalisés restent manuels. Le mode manuel retire les valeurs imposées sans effacer celles déjà présentes dans `server.properties` : ce n’est pas une restauration des valeurs d’origine. Pour éditer librement ces deux distances, passez d’abord en mode manuel. Les conteneurs personnalisés qui désactivent explicitement la gestion de `server.properties` refusent l’application du profil.

Les réglages sont conservés lors d’une recréation ordinaire du conteneur. Si le conteneur a été supprimé entièrement hors Padock puis réparé, réappliquez le profil ; les valeurs déjà écrites dans le monde restent présentes, mais les variables et l’étiquette Docker ont disparu. Redéployez aussi les agents pour disposer de ces nouvelles routes.

**Limites :** ce n’est pas un régulateur dynamique de TPS ni un moteur de ticks multithreadé. Réduire la simulation peut arrêter des fermes éloignées et les chunk loaders de mods peuvent maintenir des zones actives. Les réglages spécifiques à un mod ou à un monde peuvent remplacer les distances globales. Une machine coûteuse dans une zone active reste coûteuse ; aucune garantie de 20 TPS n’est donnée. Aucun tick rate, entité, recette, redstone, sauvegarde automatique ou watchdog n’est désactivé. Aucun mod/plugin ni rapport de diagnostic n’est installé ou publié automatiquement.

Pour trouver les ticks coûteux, utilisez [le guide Spark](https://spark.lucko.me/docs/guides/Finding-lag-spikes) avec une version compatible avec votre loader. Les profils reposent sur [les propriétés Minecraft exposées par l’image Docker](https://docker-minecraft-server.readthedocs.io/en/latest/configuration/server-properties/).

`npm run test:minecraft-optimization` teste les profils, versions, loaders et le retour à la configuration Docker précédente en cas d’échec. Ce test utilise Docker simulé, pas un modpack en charge réelle.

`npm run test:runtime` vérifie les créations concurrentes, la capacité, l’isolation des files par nœud, les caches, les limites des conteneurs et le délai d’arrêt avec un agent/Docker simulés et un vrai processus du panel.

Références Docker : [rotation json-file](https://docs.docker.com/engine/logging/drivers/json-file/), [délai de redémarrage](https://docs.docker.com/reference/cli/docker/container/restart/).
