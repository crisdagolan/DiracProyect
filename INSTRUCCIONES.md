# Par de Dirac: cómo retomar el proyecto

Dos ventanas del navegador, una con un electrón (azul) y otra con un positrón (rojo).
Al acercarlas aparece un filamento entre ellas; si se solapan, se aniquilan y emiten fotones gamma.

## Paso a paso

1. Abre el proyecto `DiracProyect` en PyCharm.
2. Arranca el servidor. En la pestaña **Terminal** de PyCharm, dentro de la carpeta del proyecto:
   ```
   python -m http.server 8080
   ```
   Si `python` no se reconoce, usa `py -m http.server 8080`. Deja esa terminal abierta mientras lo usas.
3. Abre la primera ventana de Chrome en `http://localhost:8080/`.
4. Abre una segunda ventana de Chrome (separada, no una pestaña) con la misma dirección y ponla al lado de la primera.
5. Arrastra una ventana para acercarla o alejarla de la otra.

Para detenerlo: Ctrl+C en la terminal de PyCharm y cierra las ventanas.

## Parámetros en la URL

Se añaden al final de la dirección. Cada ventana lee su propia URL, así que conviene usar los mismos valores en las dos.

| Parámetro | Qué hace | Por defecto |
|---|---|---|
| `?bloom=2` | Intensidad del resplandor suave (0 = apagado) | 2 |
| `?q=0.6` | Calidad/cantidad de partículas (0.1 a 2) | 1 |
| `?clear=1` | Reinicia la lista de ventanas guardada | |

Para combinar parámetros, únelos con `&`: `http://localhost:8080/?bloom=1.5&q=0.8`

Para cambiar el valor por defecto del bloom de forma fija, edita en `main.js` la línea
`const BLOOM = ... : 2.0;`

## Si algo falla

- **Ventana fantasma o esferas mal ubicadas:** abre `http://localhost:8080/?clear=1` una vez, ciérrala y vuelve a abrir las dos ventanas normales.
- **Los cambios no se ven:** recarga con Ctrl+F5.
- **Va lento:** usa `?q=0.6`.
- **Pantalla en negro y la consola de Chrome (F12) habla de "MIME type":** usa otro servidor: `npx http-server -p 8080`.
- **`ERR_CONNECTION_REFUSED`:** el servidor no está corriendo; repite el paso 2.

## Notas

- Deben ser ventanas separadas, no pestañas de la misma ventana: las pestañas comparten posición y una pestaña oculta no dibuja.
- Solo las dos primeras ventanas son partículas; una tercera ventana funciona como espectador.
- Los cambios no están en un commit de git; si quieres conservarlos en el historial, haz commit.
