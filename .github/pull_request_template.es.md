<!-- translation-source: .github/pull_request_template.md -->
[Original en inglés](pull_request_template.md)

## Antes de cambiar la autenticación

Antes de diseñar, revisar, modificar, configurar o desplegar cambios de seguridad o autenticación, lee las [reglas del programa y del acceso a la placa](https://github.com/callin2/farm_studio_system/blob/e5b15920fc110c6432b0240b9acd25688054497f/docs/design/PROGRAM-AUTH-TO-BE.ko.md) y el contrato y la implementación reales del proveedor. Si faltan o se contradicen, detente e informa. El original del agricultor es independiente de la conexión y las claves de la placa. Poseer un archivo no otorga control.

Antes de cualquier cambio de autenticación, explica con el formulario los efectos sobre original, permisos, cableado y operación en caso de reinicio o desconexión, sustitución por avería, varios invernaderos y uso antes de comprar. Obtén el **permiso previo y explícito del propio usuario (propietario)**. Incluye excepciones de desarrollo, recuperación, claves, firmas y cambios de conexión o almacenamiento que afecten al acceso o la confianza, como buscar por identificador del armario y clave pública. Sin permiso o fuera de su alcance, solo se permiten investigación de solo lectura y propuestas. Una instrucción general, una demostración o un despliegue automático no equivalen a permiso.

Enlace a los cuatro impactos y al permiso previo (sin secretos), o motivo por el que no aplica:

## Problema y comportamiento resultante

IDs de issue / contrato y rutas de documentos requeridas:
Base SHA / candidate SHA exactos / rutas de fuentes y fixtures:
Alcance permitido y requisitos previos:

## Oráculo independiente y verificación

Resultados esperados y su fuente autorizada (no generados a partir de esta implementación):
Comandos antes / después, códigos de salida, resultados e identidades exactas de artefactos/informes:
Casos límite / de fallo, y el resultado de debilitar deliberadamente la protección:
Comprobaciones de regresión y limitaciones restantes (host / Device / físicas):

## Revisar por separado la evidencia modificada

- [ ] Revisé cualquier eliminación o debilitamiento de una regla de protección por separado de las modificaciones de valores esperados.
- [ ] Revisé los cambios del oráculo, las aserciones perdidas, las pruebas eliminadas/omitidas/marcadas como todo y los cambios en la lista de runners.
- [ ] Revisé los cambios en requirement status, testIds, locator digest y pendingReason.
- [ ] Expliqué el riesgo de que la implementación y sus pruebas compartan el mismo malentendido; la concordancia native/WASM es solo evidencia de portabilidad.
- [ ] Todo cambio legítimo de especificación cita evidencia autorizada y una revisión de significado independiente.
- [ ] La documentación bilingüe/el changelog pertinentes y los controles obligatorios del repositorio siguen intactos.

Referencia: [paquete de contribución acotado](../docs/AI-CONTRIBUTION-PACKAGE.es.md).
