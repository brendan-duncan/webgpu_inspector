// Serializing GPU object descriptors for the AddObject messages the inspector
// sends to the DevTools panel. A descriptor references other GPU objects (a bind
// group's layout and resources, a pipeline's shader modules), which are sent as
// `{ __id, __class }` so the panel can link to its own record of them.

// Is the value a number, string, boolean, null, or undefined (or falsy)?
function isPrimitiveType(obj) {
  return !obj || obj.constructor === String || obj.constructor === Number || obj.constructor === Boolean;
}

// Is the object a typed array (or DataView), or an ArrayBuffer?
function isTypedArray(obj) {
  return !!obj && (obj instanceof ArrayBuffer || ArrayBuffer.isView(obj));
}

function isArray(obj) {
  return obj && obj.constructor === Array;
}

// Duplicate an array, optionally replacing GPU objects with their IDs so it can be serialized
// for sending to the devtools panel.
export function duplicateArray(array, replaceGpuObjects) {
  const newArray = new Array(array.length);
  for (let i = 0, l = array.length; i < l; ++i) {
    const x = array[i];
    if (isPrimitiveType(x)) {
      newArray[i] = x;
    } else if (x.__id !== undefined) {
      if (replaceGpuObjects) {
        // Replace GPU objects with an object containing just the id and class name.
        // This allows the devtools panel to reference its version of the object.
        newArray[i] = { __id: x.__id, __class: x.constructor.name };
      } else {
        newArray[i] = x;
      }
    } else if (isTypedArray(x)) {
      newArray[i] = x;
    } else if (isArray(x)) {
      // Arrays and objects can be nested, so duplicate them recursively.
      newArray[i] = duplicateArray(x, replaceGpuObjects);
    } else if (x instanceof Object) {
      // Arrays and objects can be nested, so duplicate them recursively.
      newArray[i] = duplicateObject(x, replaceGpuObjects);
    } else {
      newArray[i] = x;
    }
  }
  return newArray;
}

// Duplicate an object, optionally replacing GPU objects with their IDs so it can be serialized
// for sending to the devtools panel. Keys starting with "_" and undefined values are dropped.
// An object with a `label` (and no inspector id) is kept by reference rather than copied.
export function duplicateObject(object, replaceGpuObjects) {
  const obj = {};
  for (const key in object) {
    if (key.startsWith("_")) {
      continue;
    }
    const x = object[key];
    if (x === undefined) {
      continue;
    }
    if (isPrimitiveType(x)) {
      obj[key] = x;
    } else if (x.__id !== undefined) {
      if (replaceGpuObjects) {
        // Replace GPU objects with an object containing just the id and class name.
        // This allows the devtools panel to reference its version of the object.
        obj[key] = { __id: x.__id, __class: x.constructor.name };
      } else {
        obj[key] = x;
      }
    } else if (x.label !== undefined) {
      obj[key] = x;
    } else if (isTypedArray(x)) {
      obj[key] = x;
    } else if (isArray(x)) {
      // Arrays and objects can be nested, so duplicate them recursively.
      obj[key] = duplicateArray(x, replaceGpuObjects);
    } else if (x instanceof Object) {
      // Arrays and objects can be nested, so duplicate them recursively.
      obj[key] = duplicateObject(x, replaceGpuObjects);
    } else {
      obj[key] = x;
    }
  }
  return obj;
}

/**
 * JSON for a descriptor with GPU objects replaced by `{ __id, __class }`:
 * `JSON.stringify(duplicateObject(descriptor, true))`. Returns null (and logs) if the
 * descriptor can't be serialized.
 *
 * The copy is kept deliberately. A single JSON.stringify pass with a replacer function
 * that applies duplicateObject's rules produces the same string without building the
 * copy, but measured 2.2-2.6x slower in V8 (a bind group descriptor: ~1.1us copy +
 * stringify, ~2.4us with a replacer): any replacer function takes JSON.stringify off
 * its fast path, and the copy itself is only ~30% of the cost.
 * @param {Object} descriptor
 * @returns {string|null}
 */
export function stringifyDescriptor(descriptor) {
  if (descriptor === undefined || descriptor === null) {
    // for...in over nothing: duplicateObject returns {}. createView() with no
    // descriptor, called every frame for the canvas texture, is the common case.
    return "{}";
  }
  try {
    return JSON.stringify(duplicateObject(descriptor, true));
  } catch (e) {
    console.log(e.message);
    return null;
  }
}
