<p align="center">
  <img src="https://capsule-render.vercel.app/api?type=waving&color=0:121212,100:3a3a3a&height=200&section=header&text=3dbuildllm&fontSize=50&fontColor=e5e5e5&animation=fadeIn" width="100%" alt="Banner" />
</p>

3dbuildllm es un proyecto experimental para modelar en 3D utilizando los LLMs

<p align="center">
  <img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/version-v5.6e-00f5ff?style=flat-square" alt="Versión" />
  <img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="Licencia" />
  <img src="https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen?style=flat-square" alt="Node" />
  <img src="https://img.shields.io/badge/estado-experimental%20-orange?style=flat-square" alt="Estado" />
</p>

# Preview

<p align="center">
  <img src="https://i.postimg.cc/TRTcK2CC/Screenshot-2026-12-01-15-44-45.png" width="550" alt="Demo del proyecto" />
</p>

## Explicación de cómo funciona 3dbuildllm

Un LLM que solo genera texto no puede ver imágenes ni puede por si solo generar modelos 3D, el proyecto lo resuelve aprovechando una de las mejores áreas principales en donde un modelo de lenguaje rinde mucho mejor: en la programación.

3dbuildllm dispone de un pseudolenguaje de programación que les permiten modelar modelos 3D atraves de la deducción matemática.

## Instalación

Debes de tener instalado ```npm``` para poder compilar el proyecto además de ```git``` para poder clonar el repositorio primero **(requerido)** Se recomienda hacer este procedimiento en linux. Sin embargo, es completamente posible haberlo en Windows 10 en adelante.

```bash
  git clone -b v5.6-experimental-release https://github.com/o-bin/3dbuildllm.git
  cd v5.6-experimental-release
  npm install && npm run build && npm run dev
```

## Configuración y cómo usarlo

De hecho no necesitas Claude para usarlo, puedes utilizar casi cualquier agente código siempre y cuando sea capaz de programar, si quisieras probarlo hoy mismo nada más requerirías enviarle al LLM el archivo llamado llmPrompt.ts ubicado en ```src/llmPrompt.ts```
y apartar de ahí le das el contexto suficiente para que armes un prompt. 

**Importante leer:** Se explícito con el formato de archivo y mencionale al LLM generar como ```*.b3d``` y pegar el código generado en la interfaz de la WebApp o bien, si estás utilizando un agente de código, el LLM debería editar el archivo ```scene.b3d``` para renderizar directamente en la App.

## Dudas

**¿Requieres usar Claude?**
Como he mencionado anteriormente, esto es opcional, puedes usar casi cualquier modelo de lenguaje ya sea gratuito o no siempre y cuando sea capaz de programar bien.

**¿Dónde puedo usar agentes de IA o modelos de lenguaje avanzados de manera gratuita para integrarlo con 3dbuildllm?**

Puedes usar OpenCode o bien la interfaz de Gemini AI Studio se adaptan muy bien, las recomiendo o bien usar ambos puede mejorar el resultado.

**¿Comó puedo exportar a Blender?**

En la interfaz de la App puedes encontrar una opción para exportar como un ```.glb``` las versiones de Blender modernas deberían ser capaz de soportar el formato ```*.glb```

# Contributing
Agradecería aquellas personas que quisieran contribuir a 3dbuildllm ¡las contribuciones siempre son bienvenidas!

Lease `CONTRIBUTING.md` para ver las maneras de cómo puedes empezar a contribuir.

## License

[MIT](https://choosealicense.com/licenses/mit/)



## Authors

- [o-bin](https://www.github.com/o-bin)

